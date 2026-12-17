'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const { HttpError } = require('../middleware/security');

const halfHour = 30 * 60 * 1000;
const appointmentQuery = `SELECT a.id, a.patient_id AS patientId, a.doctor_id AS doctorId,
  u.display_name AS doctorName, p.display_name AS patientName, s.name AS specialty,
  a.slot_id AS slotId, a.starts_at AS startsAt, v.ends_at AS endsAt, a.status, a.follow_up_from AS followUpFor
  FROM appointments a JOIN doctors d ON d.user_id=a.doctor_id JOIN users u ON u.id=d.user_id
  JOIN users p ON p.id=a.patient_id JOIN specialties s ON s.id=d.specialty_id
  JOIN availability v ON v.id=a.slot_id`;

function createAppointmentRepository(db, accounts, clock = Date.now) {
  const find = id => db.get(appointmentQuery + ' WHERE a.id=?', id);
  const specialties = () => db.all('SELECT id,name FROM specialties ORDER BY name');
  const doctors = specialty => db.all(`SELECT u.id, u.display_name AS name, s.id AS specialtyId, s.name AS specialty
    FROM doctors d JOIN users u ON d.user_id=u.id JOIN specialties s ON s.id=d.specialty_id
    WHERE u.active=1 AND (? IS NULL OR s.id=?) ORDER BY u.display_name`, specialty, specialty);

  const doctor = id => db.get(`SELECT u.id, u.display_name AS name, s.id AS specialtyId, s.name AS specialty
    FROM doctors d JOIN users u ON d.user_id=u.id JOIN specialties s ON s.id=d.specialty_id
    WHERE u.active=1 AND u.id=?`, id);

  function available(doctorId, from, to, limit = 2000, patientId = null) {
    return db.all(`SELECT v.id,v.starts_at AS startsAt,v.ends_at AS endsAt FROM availability v
      JOIN users u ON u.id=v.doctor_id WHERE v.doctor_id=? AND u.active=1
      AND v.starts_at>=? AND v.starts_at<? AND v.starts_at>?
      AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.status<>'cancelled'
        AND (a.slot_id=v.id OR (a.patient_id=? AND a.starts_at=v.starts_at)))
      ORDER BY v.starts_at LIMIT ?`, doctorId, from, to, clock(), patientId, limit);
  }

  function addSlots(actor, doctorId, times) {
    return db.transaction(() => {
      if (!db.get('SELECT 1 FROM doctors WHERE user_id=?', doctorId)) throw new HttpError(404, 'Doctor not found.');
      let added = 0;
      for (const time of times) {
        added += Number(db.run(`INSERT INTO availability(id,doctor_id,starts_at,ends_at) VALUES(?,?,?,?)
          ON CONFLICT(doctor_id,starts_at) DO NOTHING`, randomUUID(), doctorId, time, time + halfHour).changes);
      }
      if (added) accounts.audit(actor, 'availability_added', doctorId);
      return added;
    });
  }

  function owns(user, appointment) {
    return Boolean(appointment && ((user.role === 'patient' && user.id === appointment.patientId) ||
      (user.role === 'doctor' && user.id === appointment.doctorId)));
  }

  function owned(user, id) {
    const row = find(id);
    if (!owns(user, row)) throw new HttpError(404, 'Appointment not found.');
    return row;
  }

  function list(user) {
    const filter = user.role === 'patient' ? 'a.patient_id' : 'a.doctor_id';
    return db.all(appointmentQuery + ' WHERE ' + filter + '=? ORDER BY a.starts_at DESC LIMIT 100', user.id);
  }

  function slotFor(slotId, patientId) {
    const slot = db.get(`SELECT v.id,v.doctor_id AS doctorId,v.starts_at AS startsAt,v.ends_at AS endsAt
      FROM availability v JOIN users u ON u.id=v.doctor_id WHERE v.id=? AND u.active=1`, slotId);
    if (!slot || slot.startsAt <= clock()) throw new HttpError(409, 'This appointment time is unavailable.');
    if (db.get(`SELECT 1 FROM appointments WHERE status<>'cancelled' AND
      (slot_id=? OR (patient_id=? AND starts_at=?))`, slotId, patientId, slot.startsAt)) {
      throw new HttpError(409, 'This appointment time is unavailable.');
    }
    return slot;
  }

  function reviewSlot(doctorId, slotId, patientId) {
    const slot = slotFor(slotId, patientId);
    if (slot.doctorId !== doctorId) throw new HttpError(409, 'This appointment time is unavailable.');
    return slot;
  }

  function history(appointmentId, actor, action, from, to) {
    db.run(`INSERT INTO appointment_history(appointment_id,actor_id,action,from_slot,to_slot,occurred_at)
      VALUES(?,?,?,?,?,?)`, appointmentId, actor, action, from, to, clock());
    accounts.audit(actor, 'appointment_' + action, appointmentId);
  }

  function voiceBooking(user, proposalId) {
    return db.get(appointmentQuery + ' WHERE a.voice_proposal_id=? AND a.patient_id=?', proposalId, user.id);
  }

  function reserve(user, slotId, prepareConsultation, followUpFor = null, voiceProposal = null) {
    return db.transaction(() => {
      const previous = voiceProposal && voiceBooking(user, voiceProposal.id);
      if (previous) return previous;
      if (followUpFor) {
        const original = owned(user, followUpFor);
        if (user.role !== 'patient' || original.status !== 'completed' ||
            db.get("SELECT 1 FROM appointments WHERE follow_up_from=? AND status='scheduled'", followUpFor)) {
          throw new HttpError(409, 'A new follow-up requires a completed appointment with no upcoming follow-up.');
        }
      }
      const slot = slotFor(slotId, user.id);
      if (voiceProposal && (slot.doctorId !== voiceProposal.doctorId || slot.startsAt !== voiceProposal.startsAt)) {
        throw new HttpError(409, 'The proposed appointment has changed.');
      }
      let id;
      do { id = 'CH-' + randomBytes(9).toString('hex').toUpperCase(); } while (find(id));
      const now = clock();
      db.run(`INSERT INTO appointments(id,patient_id,doctor_id,slot_id,starts_at,status,created_at,updated_at,follow_up_from,voice_proposal_id)
        VALUES(?,?,?,?,?,'scheduled',?,?,?,?)`,
      id, user.id, slot.doctorId, slot.id, slot.startsAt, now, now, followUpFor, voiceProposal?.id ?? null);
      const appointment = find(id);
      prepareConsultation(appointment);
      history(id, user.id, 'booked', null, slot.id);
      if (voiceProposal?.method === 'voice') accounts.audit(user.id, 'appointment_verbally_confirmed', id);
      return appointment;
    });
  }

  function change(user, id, { slotId, prepareConsultation, cancelConsultation }) {
    return db.transaction(() => {
      const appointment = owned(user, id);
      if (appointment.status !== 'scheduled' || appointment.startsAt <= clock()) {
        throw new HttpError(409, 'This appointment can no longer be changed.');
      }
      if (slotId === appointment.slotId) return appointment;
      const slot = slotId ? slotFor(slotId, appointment.patientId) : null;
      cancelConsultation(appointment.id, user.id);
      if (!slot) {
        db.run("UPDATE appointments SET status='cancelled',updated_at=? WHERE id=?", clock(), id);
        history(id, user.id, 'cancelled', appointment.slotId, null);
      } else {
        db.run('UPDATE appointments SET doctor_id=?,slot_id=?,starts_at=?,updated_at=? WHERE id=?',
          slot.doctorId, slot.id, slot.startsAt, clock(), id);
        prepareConsultation(find(id));
        history(id, user.id, 'rescheduled', appointment.slotId, slot.id);
      }
      return find(id);
    });
  }

  function finish(id, status, actor) {
    db.run('UPDATE appointments SET status=?,updated_at=? WHERE id=?', status, clock(), id);
    history(id, actor, status, find(id).slotId, null);
  }

  function changes(user, id) {
    owned(user, id);
    return db.all(`SELECT action,occurred_at AS occurredAt FROM appointment_history
      WHERE appointment_id=? ORDER BY id`, id);
  }

  return { find, owned, list, changes, specialties, doctors, doctor, available, reviewSlot, addSlots, reserve, voiceBooking, change, finish };
}

module.exports = { createAppointmentRepository, halfHour };
