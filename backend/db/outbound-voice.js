'use strict';

const { randomBytes } = require('node:crypto');
const { HttpError } = require('../middleware/security');
const { allocateIdentities } = require('../services/rtc');

const active = ['starting', 'initiated', 'ringing', 'answered', 'agent_active', 'stopping'];
const activeSql = active.map(value => "'" + value + "'").join(',');
const progression = active.slice(0, -1);

function outboundRepository(db, clock, avatarUid) {
  const find = id => db.get('SELECT * FROM outbound_voice_calls WHERE id=?', id);
  const attempt = id => db.get('SELECT * FROM outbound_voice_attempts WHERE id=?', id);
  const preference = patient => db.get('SELECT * FROM outbound_voice_preferences WHERE patient_id=?', patient);
  const byChannel = channel => db.get('SELECT * FROM outbound_voice_attempts WHERE channel=?', channel);
  const byProvider = provider => db.get('SELECT * FROM outbound_voice_attempts WHERE provider_id=?', provider);

  function change(id, state, outcome = null) {
    const now = clock();
    db.run('UPDATE outbound_voice_calls SET status=?,outcome=coalesce(?,outcome),updated_at=? WHERE id=?', state, outcome, now, id);
    db.run('INSERT INTO outbound_voice_states(call_id,state,occurred_at) VALUES(?,?,?)', id, state, now);
  }

  function progress(call, state) {
    const rank = progression.indexOf(call.status);
    if (rank !== -1 && progression.indexOf(state) > rank) change(call.id, state);
  }

  function audit(patient, actor, id, action, consentVersion = null, destinationHash = null) {
    db.run(`INSERT INTO outbound_voice_audit(patient_id,actor_id,call_id,action,happened_at,consent_version,destination_hash)
      VALUES(?,?,?,?,?,?,?)`, patient, actor, id, action, clock(), consentVersion, destinationHash);
  }

  function stop(id) {
    db.run('UPDATE outbound_voice_calls SET stopped_at=coalesce(stopped_at,?) WHERE id=?', clock(), id);
    db.run('UPDATE outbound_voice_attempts SET next_poll_at=0 WHERE call_id=? AND closed_at IS NULL', id);
  }

  function setConsent(patient, target, policy, language, on, endingCall = null) {
    const current = preference(patient);
    if (on && current?.enabled === 1 && current.destination_hash === target.hash &&
        current.destination_verified_at === target.verifiedAt && current.consent_version === policy && current.language === language) return;
    if (!on && !current?.enabled) return;
    const now = clock();
    db.run(`INSERT INTO outbound_voice_preferences VALUES(?,?,?,?,?,?,?) ON CONFLICT(patient_id) DO UPDATE SET
      destination_hash=excluded.destination_hash,destination_verified_at=excluded.destination_verified_at,enabled=excluded.enabled,
      consent_version=excluded.consent_version,language=excluded.language,changed_at=excluded.changed_at`,
    patient, on ? target.hash : null, on ? target.verifiedAt : null, Number(on), policy, language, now);
    const calls = db.all(`SELECT id,status FROM outbound_voice_calls WHERE patient_id=? AND status IN ('queued',${activeSql})`, patient);
    for (const call of calls) {
      if (call.id === endingCall) continue;
      stop(call.id);
      if (call.status === 'queued') change(call.id, 'cancelled', on ? null : 'opted_out');
    }
    audit(patient, patient, null, on ? 'consent_granted' : 'consent_withdrawn',
      on ? policy : current.consent_version, on ? target.hash : current.destination_hash);
  }

  function queue(appointment, target, preferences, kind, key, actor, dueAt, dryRun, expiresAt = Infinity,
    confirmationCall = false, demoWindowStart = null) {
    const existing = db.get('SELECT id FROM outbound_voice_calls WHERE event_key=?', key);
    if (existing) return find(existing.id);
    const id = randomBytes(16).toString('hex');
    const now = clock();
    db.run(`INSERT INTO outbound_voice_calls(id,event_key,booking_id,patient_id,slot_id,kind,actor_id,status,due_at,deadline_at,
      created_at,updated_at,destination_hash,destination_verified_at,destination_masked,language,dry_run,confirmation_call,demo_window_start)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?)`,
    id, key, appointment.id, appointment.patientId, appointment.slotId, kind, actor, dueAt,
    Math.min(appointment.startsAt, expiresAt, dueAt + (kind === 'test' ? 90000 : 86400000)), now, now, target.hash, target.verifiedAt,
    target.masked, preferences.language, Number(dryRun), Number(confirmationCall), demoWindowStart);
    db.run("INSERT INTO outbound_voice_states(call_id,state,occurred_at) VALUES(?,'queued',?)", id, now);
    audit(appointment.patientId, actor, id, confirmationCall ? 'confirmation_queued' : kind === 'test' ? 'test_queued' : 'reminder_queued');
    return find(id);
  }

  function claim(item, limits) {
    const now = clock();
    if (item.demo_window_start !== null && db.get(`SELECT count(*) AS n FROM outbound_voice_attempts a
      JOIN outbound_voice_calls c ON c.id=a.call_id WHERE c.demo_window_start=?`, item.demo_window_start).n >= limits.demoWindow.limit) {
      change(item.id, 'cancelled');
      audit(item.patient_id, null, item.id, 'demo_window_limit');
      return null;
    }
    const counts = db.get(`SELECT
      count(*) FILTER (WHERE closed_at IS NULL) AS active,
      count(*) FILTER (WHERE a.created_at>?) AS cps,
      count(*) FILTER (WHERE a.created_at>? AND c.patient_id=?) AS patient
      FROM outbound_voice_attempts a JOIN outbound_voice_calls c ON c.id=a.call_id`, now - 1000, now - 86400000, item.patient_id);
    if (counts.active >= limits.concurrency || counts.cps >= limits.cps) return null;
    if (counts.patient >= limits.daily) {
      change(item.id, 'cancelled');
      audit(item.patient_id, null, item.id, 'frequency_limit');
      return null;
    }
    if (db.get(`SELECT id FROM outbound_voice_calls WHERE booking_id=? AND status IN (${activeSql})`, item.booking_id) ||
        db.get(`SELECT a.id FROM outbound_voice_attempts a JOIN outbound_voice_calls c ON c.id=a.call_id
          WHERE c.destination_hash=? AND a.closed_at IS NULL`, item.destination_hash)) return null;
    const clocked = db.get('SELECT count(*) AS n FROM outbound_voice_attempts WHERE call_id=?', item.id).n;
    const ids = allocateIdentities(avatarUid, 0x7fffffff);
    const inserted = db.run(`INSERT INTO outbound_voice_attempts(call_id,number,channel,pstn_uid,agent_uid,created_at,next_poll_at,lease_until,callback_free)
      VALUES(?,?,?,?,?,?,?,?,?)`, item.id, clocked + 1, 'cityhealth-reminder-' + randomBytes(16).toString('hex'), ids.participantUid,
    ids.agentUid, now, now, now + 180000, Number(Boolean(limits.callbackFree)));
    db.run('UPDATE outbound_voice_calls SET verified_at=NULL WHERE id=?', item.id);
    change(item.id, 'starting');
    return attempt(Number(inserted.lastInsertRowid));
  }

  function publicCall(item) {
    const attendance = db.get('SELECT confirmed_at FROM outbound_voice_attendance WHERE call_id=?', item.id);
    return { id: item.id, bookingId: item.booking_id, status: item.status, outcome: item.outcome,
      kind: item.confirmation_call ? 'confirmation' : item.kind,
      dryRun: Boolean(item.dry_run), maskedDestination: item.destination_masked, updatedAt: item.updated_at,
      awaitingVerification: item.status === 'agent_active' && !item.verified_at && !item.stopped_at && item.demo_window_start === null,
      attendanceConfirmedAt: attendance?.confirmed_at ?? null };
  }

  const history = patient => db.all('SELECT * FROM outbound_voice_calls WHERE patient_id=? ORDER BY created_at DESC LIMIT 25',
    patient).map(publicCall);
  function verify(patient, id) {
    const item = find(id);
    if (!item || item.patient_id !== patient) throw new HttpError(404, 'Reminder call not found.');
    if (item.status !== 'agent_active' || item.stopped_at || item.verified_at) {
      throw new HttpError(409, 'This call is unavailable for confirmation.');
    }
    db.run('UPDATE outbound_voice_calls SET verified_at=? WHERE id=?', clock(), id);
    audit(patient, patient, id, 'website_confirmed_active_call');
  }

  return { find, attempt, preference, byChannel, byProvider, change, progress, audit, stop, setConsent, queue, claim,
    publicCall, history, verify };
}

module.exports = { outboundRepository, active, activeSql };
