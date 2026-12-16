'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { canAccessAppointment, allocateIdentities } = require('./rtc');
const { HttpError } = require('../middleware/security');

const grantMs = 120000;
const earlyMs = 10 * 60000;
const final = ['completed', 'cancelled', 'no_show'];
const fingerprint = value => createHash('sha256').update(value).digest('hex');
const currentRoom = `SELECT id, reference, status, channel, patient_uid AS participantUid, doctor_uid AS doctorUid,
  agent_uid AS agentUid, avatar_uid AS avatarUid, opens_at AS opensAt,
  starts_at AS startsAt, ends_at AS endsAt
  FROM consultations WHERE appointment_id=? AND status<>'cancelled'`;

function createConsultations({ db, accounts, appointments, rtc, appId, avatarUid, rtcConfigured, clock = Date.now }) {
  function prepare(appointment) {
    const id = randomBytes(16).toString('hex');
    const room = allocateIdentities(avatarUid);
    const year = new Date(appointment.startsAt).getUTCFullYear();
    let reference;
    do { reference = 'CON-' + year + '-' + randomBytes(8).toString('hex').toUpperCase(); }
    while (db.get('SELECT 1 FROM consultations WHERE reference=?', reference));
    db.run(`INSERT INTO consultations(id,appointment_id,channel,patient_uid,doctor_uid,agent_uid,avatar_uid,
      opens_at,starts_at,ends_at,reference,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'scheduled')`,
    id, appointment.id, 'consultation-' + id, room.participantUid, room.doctorUid, room.agentUid, room.avatarUid,
    appointment.startsAt - earlyMs, appointment.startsAt, appointment.endsAt, reference);
    const record = 'INSERT INTO consultation_participants(consultation_id,user_id,role,uid) VALUES(?,?,?,?)';
    db.run(record, id, appointment.patientId, 'patient', room.participantUid);
    db.run(record, id, appointment.doctorId, 'doctor', room.doctorUid);
    accounts.audit(null, 'consultation_scheduled', id);
  }

  function clearGrants(roomId) {
    db.run(`UPDATE consultation_participants SET grant_hash=NULL,session_hash=NULL,grant_until=NULL,joined_at=NULL
      WHERE consultation_id=?`, roomId);
  }

  function transition(room, status, actor = null) {
    db.run('UPDATE consultations SET status=? WHERE id=?', status, room.id);
    room.status = status;
    accounts.audit(actor, 'consultation_' + status, room.id);
    if (final.includes(status)) clearGrants(room.id);
  }

  function cancel(appointmentId, actor) {
    const room = db.get(currentRoom, appointmentId);
    if (!room) return;
    if (room.status === 'in_progress' || final.includes(room.status)) {
      throw new HttpError(409, 'This consultation can no longer be changed.');
    }
    transition(room, 'cancelled', actor);
  }

  function reconcile(room, appointment) {
    if (!room || final.includes(room.status)) return;
    const now = clock();
    if (now >= room.endsAt) {
      const status = room.status === 'in_progress' ? 'completed' : 'no_show';
      transition(room, status);
      appointments.finish(appointment.id, status, null);
    } else if (room.status === 'scheduled' && now >= room.opensAt) {
      transition(room, 'ready');
    }
  }

  function summary(user, id) {
    return db.transaction(() => {
      const appointment = appointments.owned(user, id);
      const room = db.get(currentRoom, id);
      reconcile(room, appointment);
      return room ? {
        reference: room.reference, status: room.status, opensAt: room.opensAt, endsAt: room.endsAt,
        canJoin: Boolean(rtcConfigured) && ['ready', 'in_progress'].includes(room.status),
        rtcConfigured: Boolean(rtcConfigured),
      } : { status: appointment.status, canJoin: false };
    });
  }

  function grantState(room, user) {
    return db.get(`SELECT uid, grant_hash AS grantHash, session_hash AS sessionHash,
      grant_until AS grantUntil, joined_at AS joinedAt FROM consultation_participants
      WHERE consultation_id=? AND user_id=?`, room.id, user.id);
  }

  function checkGrant(participant, sessionHash, grant, now) {
    return participant && participant.grantHash === fingerprint(grant) &&
      participant.sessionHash === sessionHash && participant.grantUntil > now;
  }

  function issue(session, bookingId, existingGrant = null) {
    const sessionHash = fingerprint(session.id);
    const result = db.transaction(() => {
      const appointment = appointments.owned(session.user, bookingId);
      const room = db.get(currentRoom, bookingId);
      reconcile(room, appointment);
      if (!canAccessAppointment(session.user, appointment) || !room || !['ready', 'in_progress'].includes(room.status)) {
        return { unavailable: true };
      }
      const now = clock();
      const participant = grantState(room, session.user);
      if (!participant) return { unavailable: true };
      if (existingGrant && !checkGrant(participant, sessionHash, existingGrant, now)) {
        return { invalid: true };
      }
      if (!existingGrant && participant.grantUntil > now) {
        return { busy: true };
      }
      const grant = existingGrant || randomBytes(32).toString('hex');
      const expiresAt = Math.min(now + grantMs, room.endsAt, session.expiresAt);
      const rtcExpiresAt = now + Math.floor((expiresAt - now) / 1000) * 1000;
      const token = rtc.sign({ ...room, expiresAt }, session.user.role, now);
      const preserveAttendance = existingGrant && participant.joinedAt !== null;
      db.run(`UPDATE consultation_participants SET grant_hash=?,session_hash=?,grant_until=?,joined_at=?
        WHERE consultation_id=? AND user_id=?`,
      fingerprint(grant), sessionHash, expiresAt, preserveAttendance ? participant.joinedAt : null, room.id, session.user.id);
      if (!existingGrant) accounts.audit(session.user.id, 'consultation_grant_issued', room.id);
      return { token, appId, channel: room.channel, uid: participant.uid, grant, expiresAt,
        grantExpiresAt: expiresAt, rtcExpiresAt, serverTime: now, endsAt: room.endsAt,
        peerUid: session.user.role === 'patient' ? room.doctorUid : room.participantUid };
    });
    if (result.unavailable) throw new HttpError(409, 'This consultation is not open.');
    if (result.invalid) throw new HttpError(403, 'Consultation grant is invalid or expired.');
    if (result.busy) throw new HttpError(409, 'A consultation grant is already active for this participant.');
    return result;
  }

  function event(session, bookingId, grant, eventName) {
    const result = db.transaction(() => {
      const appointment = appointments.owned(session.user, bookingId);
      const room = db.get(currentRoom, bookingId);
      reconcile(room, appointment);
      if (!room || !['ready', 'in_progress'].includes(room.status)) return { unavailable: true };
      const now = clock();
      const participant = grantState(room, session.user);
      if (!checkGrant(participant, fingerprint(session.id), grant, now)) return { invalid: true };
      if (eventName === 'completed') {
        if (session.user.role !== 'doctor' || room.status !== 'in_progress' || participant.joinedAt === null) {
          throw new HttpError(403, 'Only the assigned attending doctor can complete an active consultation.');
        }
        transition(room, 'completed', session.user.id);
        appointments.finish(bookingId, 'completed', session.user.id);
      } else if (eventName === 'joined' && participant.joinedAt === null) {
        db.run('UPDATE consultation_participants SET joined_at=? WHERE consultation_id=? AND user_id=?',
          now, room.id, session.user.id);
        accounts.audit(session.user.id, 'consultation_joined', room.id);
        const present = db.get(`SELECT count(*) AS total FROM consultation_participants
          WHERE consultation_id=? AND joined_at IS NOT NULL AND grant_until>?`, room.id, now);
        if (present.total === 2 && room.status === 'ready') transition(room, 'in_progress', session.user.id);
      } else if (eventName === 'left') {
        db.run(`UPDATE consultation_participants SET grant_hash=NULL,session_hash=NULL,grant_until=NULL,joined_at=NULL
          WHERE consultation_id=? AND user_id=?`, room.id, session.user.id);
        accounts.audit(session.user.id, participant.joinedAt === null ? 'consultation_grant_released' : 'consultation_left', room.id);
      }
      return { status: room.status };
    });
    if (result.unavailable) throw new HttpError(409, 'This consultation is not open.');
    if (result.invalid) throw new HttpError(403, 'Consultation grant is invalid or expired.');
    return result;
  }

  function revokeSession(session) {
    const hash = fingerprint(session.id);
    db.transaction(() => {
      const active = db.all('SELECT consultation_id AS id FROM consultation_participants WHERE session_hash=?', hash);
      for (const room of active) accounts.audit(session.user.id, 'consultation_grant_revoked', room.id);
      db.run(`UPDATE consultation_participants SET grant_hash=NULL,session_hash=NULL,grant_until=NULL,joined_at=NULL
        WHERE session_hash=?`, hash);
    });
  }

  function requireJoinedGrant(session, roomId, grant) {
    const participant = grantState({ id: roomId }, session.user);
    if (!checkGrant(participant, fingerprint(session.id), grant, clock()) || participant.joinedAt === null) {
      throw new HttpError(403, 'An active consultation grant is required.');
    }
  }

  return { prepare, cancel, summary, issue, event, revokeSession, requireJoinedGrant };
}

module.exports = { createConsultations };
