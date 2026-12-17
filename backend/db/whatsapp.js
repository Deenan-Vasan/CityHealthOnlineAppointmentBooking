'use strict';

const { randomBytes } = require('node:crypto');
const { contactCrypto } = require('../services/contact-crypto');
const { phonePattern } = require('../config/whatsapp');
const { HttpError } = require('../middleware/security');

const hour = 3600000;
const day = 24 * hour;
const providerId = /^[a-zA-Z0-9._+\/=:-]{1,256}$/;
const statuses = new Set(['sent', 'delivered', 'read', 'failed']);
const states = ['accepted', 'sent', 'delivered', 'read'];
const reminders = new Set(['reminder', 'join', 'followup']);
const terminal = ['sent','delivered','read','failed','skipped','superseded','dry_run','unknown'];

function whatsappRepository(db, config, clock, permitsLive = (_phone, synthetic) => !synthetic, permitsDemoWhatsApp) {
  const crypto = contactCrypto(config.key);
  const hash = crypto.digest;
  const contact = patient => db.get('SELECT * FROM whatsapp_contacts WHERE patient_id=?', patient);
  const event = id => db.get('SELECT * FROM whatsapp_events WHERE id=?', id);
  const destination = number => hash('destination', number);
  const canVerify = row => !row?.mobile_synthetic || (row.phone_hash && permitsLive(open(row), true));
  const channelVerified = row => Boolean(row?.state === 'verified' && row.policy === config.policy &&
    (permitsDemoWhatsApp || canVerify(row)));
  const verified = row => channelVerified(row) && (config.dryRun || permitsLive(open(row), Boolean(row.mobile_synthetic)));
  const eligible = (row, item) => verified(row) && row.consent_at <= item.created_at &&
    db.get('SELECT active FROM users WHERE id=?', row.patient_id)?.active === 1;

  const seal = (patient, number) => crypto.seal('whatsapp:' + patient, number);
  const openMobile = row => crypto.open('mobile:' + row.patient_id, row.mobile_sealed);
  const open = row => row.phone_sealed ? crypto.open('whatsapp:' + row.patient_id, row.phone_sealed) : openMobile(row);

  function consentHistory(patient, action, row = contact(patient)) {
    db.run(`INSERT INTO whatsapp_consent_history(patient_id,action,policy,occurred_at,destination_hash)
      VALUES(?,?,?,?,?)`, patient, action, row.policy, clock(), row.phone_hash);
  }

  function profile(patient) {
    const row = contact(patient);
    const active = config.enabled && Boolean(config.key);
    const number = active && row?.phone_hash ? open(row) : null;
    const messages = db.all(`SELECT kind,appointment_id AS bookingId,state,updated_at AS updatedAt
      FROM whatsapp_events WHERE patient_id=? AND created_at>=? AND NOT (state='skipped' AND reason='no_consent')
      AND (destination_hash IS NOT NULL OR EXISTS (SELECT 1 FROM whatsapp_contacts c WHERE c.patient_id=whatsapp_events.patient_id
        AND c.phone_hash IS NOT NULL AND c.consent_at<=whatsapp_events.created_at)) ORDER BY id DESC LIMIT 40`, patient, clock() - config.retention * day);
    const replies = db.all(`SELECT r.action,e.appointment_id AS bookingId,r.occurred_at AS occurredAt
      FROM whatsapp_replies r JOIN whatsapp_events e ON e.id=r.event_id JOIN appointments a ON a.id=e.appointment_id
      WHERE e.patient_id=? AND e.slot_id=a.slot_id AND a.status='scheduled' AND a.starts_at>? AND r.occurred_at>=?
      AND NOT EXISTS (SELECT 1 FROM whatsapp_events n WHERE n.appointment_id=e.appointment_id AND n.id>e.id
        AND n.kind IN ('rescheduled','cancelled'))
      ORDER BY r.occurred_at DESC LIMIT 15`, patient, clock(), clock() - day);
    return { enabled: active, dryRun: config.dryRun, state: row?.state || 'off', policy: config.policy,
      consentAt: row?.consent_at ?? null, verifiedAt: row?.verified_at ?? null, maskedNumber: number ? '•••• ' + number.slice(-4) : null,
      canVerify: Boolean(config.webhookReady && phonePattern.test(config.businessPhone || '') && canVerify(row)), messages, replies };
  }

  function setConsent(patient, number, policy) {
    if (policy !== config.policy) throw new HttpError(409, 'The notification policy changed. Refresh and review it.');
    if (typeof number !== 'string' || !phonePattern.test(number)) throw new HttpError(400, 'Enter a valid E.164 WhatsApp number.');
    const previous = contact(patient);
    const digest = destination(number);
    if (previous?.mobile_hash && previous.mobile_hash !== digest) {
        throw new HttpError(409, 'Use your registered account mobile or change it in your profile.');
    }
    if (previous?.phone_hash === digest && previous.policy === policy && previous.state !== 'withdrawn') return;
    const now = clock();
    db.run(`INSERT INTO whatsapp_contacts(patient_id,phone_sealed,phone_hash,state,policy,consent_at,updated_at)
      VALUES(?,?,?,'pending',?,?,?) ON CONFLICT(patient_id) DO UPDATE SET phone_sealed=excluded.phone_sealed,
      phone_hash=excluded.phone_hash,state='pending',policy=excluded.policy,consent_at=excluded.consent_at,updated_at=excluded.updated_at,
      verified_at=NULL,challenge_hash=NULL,challenge_until=NULL`,
    patient, previous?.mobile_hash ? null : seal(patient, number), digest, policy, now, now);
    consentHistory(patient, previous?.phone_hash && previous.phone_hash !== digest ? 'destination_changed' : 'opted_in');
    invalidatePatient(patient, 'contact_changed');
  }

  function optIn(patient, number, policy) {
    db.transaction(() => setConsent(patient, number, policy));
    return profile(patient);
  }

  function invalidatePatient(patient, reason) {
    db.run("UPDATE whatsapp_events SET state='skipped',reason=?,updated_at=? WHERE patient_id=? AND state='queued'",
      reason, clock(), patient);
  }

  function clearContact(patient) {
    const previous = contact(patient);
    if (!previous || previous.state === 'withdrawn') return;
    db.run(`UPDATE whatsapp_contacts SET state='withdrawn',phone_sealed=NULL,phone_hash=NULL,verified_at=NULL,
      challenge_hash=NULL,challenge_until=NULL,updated_at=? WHERE patient_id=?`, clock(), patient);
    consentHistory(patient, 'withdrawn', previous);
    invalidatePatient(patient, 'withdrawn');
  }

  function withdraw(patient) {
    db.transaction(() => clearContact(patient));
    return profile(patient);
  }

  function withdrawBySender(sender) {
    const rows = db.all("SELECT * FROM whatsapp_contacts WHERE phone_hash=? AND state IN ('verified','pending')", sender);
    for (const row of rows) {
      if (row.state === 'verified' || (permitsDemoWhatsApp && row.mobile_synthetic && row.phone_hash === row.mobile_hash)) {
        clearContact(row.patient_id);
      }
    }
  }

  function challenge(patient) {
    if (permitsDemoWhatsApp) throw new HttpError(404, 'WhatsApp verification is disabled in this demo.');
    if (!config.webhookReady || !phonePattern.test(config.businessPhone || '')) {
      throw new HttpError(503, 'Phone verification is not configured.');
    }
    if (!canVerify(contact(patient))) throw new HttpError(409, 'WhatsApp verification is unavailable for this test destination.');
    const code = 'CITYHEALTH VERIFY ' + randomBytes(18).toString('base64url');
    const validUntil = clock() + 10 * 60000;
    const update = db.run(`UPDATE whatsapp_contacts SET challenge_hash=?,challenge_until=?
      WHERE patient_id=? AND state='pending' AND policy=? AND phone_hash IS NOT NULL`,
    hash('challenge', code), validUntil, patient, config.policy);
    if (!update.changes) throw new HttpError(409, 'Save a pending WhatsApp number first.');
    return { code, validUntil, link: 'https://wa.me/' + config.businessPhone.slice(1) };
  }

  function confirmPhone(sender, text) {
    if (permitsDemoWhatsApp) return;
    if (typeof text !== 'string' || !/^CITYHEALTH VERIFY [a-zA-Z0-9_-]{24}$/.test(text)) return;
    const row = db.get(`SELECT * FROM whatsapp_contacts WHERE state='pending' AND phone_hash=? AND
      challenge_hash=? AND challenge_until>? AND policy=?`, sender, hash('challenge', text), clock(), config.policy);
    if (!row || !canVerify(row) || db.get("SELECT 1 FROM whatsapp_contacts WHERE phone_hash=? AND state='verified'", sender) ||
        db.get('SELECT active FROM users WHERE id=?', row.patient_id)?.active !== 1) return;
    db.run(`UPDATE whatsapp_contacts SET state='verified',verified_at=?,updated_at=?,challenge_hash=NULL,challenge_until=NULL
      WHERE patient_id=?`, clock(), clock(), row.patient_id);
    consentHistory(row.patient_id, 'verified');
  }

  function update(id, state, reason = null) {
    db.run('UPDATE whatsapp_events SET state=?,reason=?,updated_at=? WHERE id=?', state, reason, clock(), id);
  }

  function enqueueReminder({ kind, bookingId, dueAt, idempotencyKey }) {
    if (!reminders.has(kind) || typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(idempotencyKey) ||
        !Number.isSafeInteger(dueAt) || dueAt < clock()) throw new Error('Invalid reminder definition');
    return db.transaction(() => {
      const item = db.get('SELECT * FROM appointments WHERE id=?', bookingId);
      if (!item || item.status !== 'scheduled' || (kind === 'followup' && !item.follow_up_from) || dueAt >= item.starts_at + 1800000) {
        throw new Error('Appointment is not eligible for this reminder');
      }
      const key = 'reminder:' + bookingId + ':' + kind + ':' + idempotencyKey;
      db.run(`INSERT INTO whatsapp_events(event_key,kind,appointment_id,patient_id,slot_id,created_at,due_at,expires_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING`, key, kind, bookingId, item.patient_id, item.slot_id,
      clock(), dueAt, Math.min(dueAt + hour, item.starts_at + 1800000), clock());
      return db.get('SELECT id FROM whatsapp_events WHERE event_key=?', key).id;
    });
  }

  function enqueueScheduledReminder({ kind, bookingId, dueAt, expiresAt, idempotencyKey }) {
    const item = db.get("SELECT * FROM appointments WHERE id=? AND status='scheduled'", bookingId);
    const target = item && verifiedDestination(item.patient_id);
    const now = clock();
    if (!item || !target || !reminders.has(kind) || (kind === 'followup' && !item.follow_up_from) ||
        typeof idempotencyKey !== 'string' || !/^p8:[a-zA-Z0-9:_-]{1,120}$/.test(idempotencyKey) ||
        !Number.isSafeInteger(dueAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= Math.max(dueAt, now) ||
        expiresAt >= item.starts_at) throw new Error('Invalid scheduled WhatsApp reminder');
    const key = 'reminder:' + bookingId + ':' + kind + ':' + idempotencyKey;
    db.run(`INSERT INTO whatsapp_events(event_key,kind,appointment_id,patient_id,slot_id,created_at,due_at,expires_at,updated_at,
      destination_hash,verified_generation) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING`,
    key, kind, bookingId, item.patient_id, item.slot_id, now, dueAt, expiresAt, now, target.hash, target.verifiedAt);
    return db.get('SELECT id FROM whatsapp_events WHERE event_key=?', key).id;
  }

  function isCurrent(item, appointment) {
    if (item.slot_id !== appointment?.slotId || item.patient_id !== appointment.patientId) return false;
    if (item.kind === 'summary') return appointment.status === 'completed' && Boolean(db.get(
      'SELECT 1 FROM approved_summaries WHERE consultation_id=? AND expires_at>?', item.consultation_id, clock()));
    if (item.kind === 'followup') return Boolean(appointment.followUpFor) && appointment.status === 'scheduled' && appointment.startsAt > clock();
    if (item.kind === 'cancelled') return appointment.status === 'cancelled';
    return appointment.status === 'scheduled' && appointment.endsAt > clock();
  }

  function payloadContext(item, appointment) {
    if (item.kind === 'rescheduled') {
      const previous = db.get('SELECT starts_at FROM availability WHERE id=?', item.previous_slot_id);
      return { previousStartsAt: previous?.starts_at };
    }
    if (item.kind === 'followup') {
      const previous = db.get(`SELECT c.starts_at FROM consultations c JOIN appointments a ON a.id=c.appointment_id
        WHERE a.id=? AND a.patient_id=? AND c.status='completed'`, appointment.followUpFor, item.patient_id);
      return { previousConsultationStartsAt: previous?.starts_at };
    }
    if (item.kind === 'summary') {
      const room = db.get("SELECT reference, starts_at FROM consultations WHERE id=? AND appointment_id=? AND status='completed'",
        item.consultation_id, item.appointment_id);
      return { consultationReference: room?.reference, consultationStartsAt: room?.starts_at };
    }
    return {};
  }

  function startAttempt(item, row, actions) {
    const now = clock();
    const number = item.attempt_count + 1;
    db.run(`UPDATE whatsapp_events SET attempt_count=?,destination_hash=?,state='sending',reason=NULL,updated_at=? WHERE id=?`,
      number, row.phone_hash, now, item.id);
    db.run('INSERT INTO whatsapp_attempts(event_id,number,started_at) VALUES(?,?,?)', item.id, number, now);
    db.run('DELETE FROM whatsapp_reply_tokens WHERE event_id=?', item.id);
    const replies = {};
    for (const action of actions) {
      const value = randomBytes(18).toString('base64url');
      replies[action] = value;
      db.run('INSERT INTO whatsapp_reply_tokens VALUES(?,?,?,?)',
        hash('reply', value), item.id, action, now + 2 * day);
    }
    return { id: item.id, number, to: open(row), replies };
  }

  function finishAttempt(attempt, result, reason = null, dueAt = null) {
    db.run('UPDATE whatsapp_attempts SET result=?,completed_at=? WHERE event_id=? AND number=?',
      reason || result, clock(), attempt.id, attempt.number);
    update(attempt.id, result, reason);
    if (dueAt !== null) db.run('UPDATE whatsapp_events SET due_at=? WHERE id=?', dueAt, attempt.id);
  }

  function retryableConfirmation(item) {
    if (item.kind !== 'confirmation' || item.state !== 'failed' || item.reason !== 'provider_rejected' ||
        item.attempt_count !== 1 || item.provider_id || item.meta_id || !item.destination_hash) return null;
    const original = db.get(`SELECT * FROM whatsapp_attempts WHERE event_id=? AND number=1
      AND completed_at IS NOT NULL AND result='provider_rejected'`, item.id);
    if (!original || db.get('SELECT 1 FROM whatsapp_delivery_history WHERE event_id=?', item.id) ||
        db.get('SELECT 1 FROM whatsapp_receipts WHERE destination_hash=? AND received_at>=?', item.destination_hash, original.started_at)) return null;
    return original;
  }

  function receipt(metaId, state, recipient, time) {
    if (typeof metaId !== 'string' || !providerId.test(metaId) || !statuses.has(state) || !recipient || !time) return;
    db.run(`INSERT INTO whatsapp_receipts VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`, metaId, state, recipient, time, clock());
    applyReceipts(metaId);
  }

  function applyReceipts(metaId) {
    const item = db.get('SELECT * FROM whatsapp_events WHERE meta_id=?', metaId);
    if (!item) return;
    const records = db.all(`SELECT * FROM whatsapp_receipts WHERE meta_id=? AND destination_hash=?
      ORDER BY provider_time,state`, metaId, item.destination_hash);
    const responseState = db.get('SELECT result FROM whatsapp_attempts WHERE event_id=? AND number=?',
      item.id, item.attempt_count)?.result;
    let result = states.includes(responseState) || responseState === 'failed' ? responseState : 'accepted';
    let latestAt = 0;
    for (const row of records) {
      db.run(`INSERT INTO whatsapp_delivery_history(event_id,state,provider_time,received_at)
        VALUES(?,?,?,?) ON CONFLICT DO NOTHING`, item.id, row.state, row.provider_time, row.received_at);
      const currentRank = states.indexOf(result);
      if (row.state === 'failed') {
        if (currentRank < 2 && row.provider_time >= latestAt) result = 'failed';
      } else if (states.indexOf(row.state) > currentRank && (result !== 'failed' ||
          row.state !== 'sent' || row.provider_time > latestAt)) result = row.state;
      latestAt = row.provider_time;
    }
    if (records.length && result !== item.state) update(item.id, result);
  }

  function accepted(attempt, result) {
    if (typeof result?.id !== 'string' || !providerId.test(result.id) ||
        (result.channel_id && result.channel_id !== config.channel) ||
        (result.account_id && result.account_id !== config.authId)) throw new Error('Unrecognized Vobiz response');
    const metaId = typeof result.meta_message_id === 'string' && result.meta_message_id.startsWith('wamid.') &&
      result.meta_message_id !== result.id && providerId.test(result.meta_message_id) ? result.meta_message_id : null;
    const state = statuses.has(result.status) ? result.status : 'accepted';
    db.run('UPDATE whatsapp_events SET provider_id=?,meta_id=? WHERE id=?', result.id, metaId, attempt.id);
    finishAttempt(attempt, state);
    db.run(`INSERT INTO whatsapp_delivery_history(event_id,state,provider_time,received_at) VALUES(?,?,?,?)`,
      attempt.id, state, clock(), clock());
    if (metaId) applyReceipts(metaId);
  }

  function button(sender, message, time) {
    const payload = message.type === 'button' ? message.button?.payload :
      message.type === 'interactive' && message.interactive?.type === 'button_reply' ? message.interactive.button_reply?.id : null;
    if (!sender || !time || typeof payload !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(payload) ||
        !providerId.test(message.id || '') || !providerId.test(message.context?.id || '')) return;
    const record = db.get(`SELECT r.action,e.id,e.patient_id,e.destination_hash FROM whatsapp_reply_tokens r
      JOIN whatsapp_events e ON e.id=r.event_id JOIN appointments a ON a.id=e.appointment_id
      WHERE r.token_hash=? AND r.expires_at>? AND e.meta_id=? AND e.destination_hash=?
      AND a.status='scheduled' AND a.slot_id=e.slot_id AND a.starts_at>? AND e.state IN ('accepted','sent','delivered','read')
      AND NOT EXISTS (SELECT 1 FROM whatsapp_events n WHERE n.appointment_id=e.appointment_id AND n.id>e.id
        AND n.kind IN ('rescheduled','cancelled'))`,
    hash('reply', payload), clock(), message.context.id, sender, clock());
    if (!record) return;
    const row = contact(record.patient_id);
    if (!verified(row) || row.phone_hash !== sender || db.get('SELECT active FROM users WHERE id=?', row.patient_id)?.active !== 1) return;
    db.run('INSERT INTO whatsapp_replies VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      hash('inbound', message.id), record.id, record.action, time);
  }

  function maintenance() {
    const now = clock();
    db.transaction(() => {
      const expired = db.all("SELECT patient_id,policy,phone_hash FROM whatsapp_contacts WHERE state='pending' AND updated_at<=?", now - 30 * day);
      for (const row of expired) {
        db.run(`UPDATE whatsapp_contacts SET state='withdrawn',phone_sealed=NULL,phone_hash=NULL,challenge_hash=NULL,challenge_until=NULL,
          updated_at=? WHERE patient_id=?`, now, row.patient_id);
        consentHistory(row.patient_id, 'expired', row);
      }
      db.run(`UPDATE whatsapp_contacts SET challenge_hash=NULL,challenge_until=NULL WHERE challenge_until<=?`, now);
      db.run(`UPDATE whatsapp_attempts SET completed_at=?,result='outcome_unknown' WHERE completed_at IS NULL AND started_at<=?`, now, now - 60000);
      db.run(`UPDATE whatsapp_events SET state='unknown',reason='outcome_unknown',updated_at=? WHERE state='sending' AND updated_at<=?`,
        now, now - 60000);
      db.run("UPDATE whatsapp_events SET state='skipped',reason='expired',updated_at=? WHERE state='queued' AND expires_at<=?", now, now);
      const cutoff = now - config.retention * day;
      db.run('DELETE FROM whatsapp_receipts WHERE received_at<?', cutoff);
      db.run('DELETE FROM whatsapp_webhooks WHERE received_at<?', cutoff);
      db.run('DELETE FROM whatsapp_reply_tokens WHERE expires_at<=?', now);
      db.run(`DELETE FROM whatsapp_events WHERE created_at<? AND state IN (${terminal.map(() => '?').join(',')},'accepted')`,
        cutoff, ...terminal);
      db.run('DELETE FROM whatsapp_consent_history WHERE occurred_at<?', cutoff);
    });
  }

  function verifiedDestination(patient) {
    const row = contact(patient);
    if (!config.key || !verified(row) || db.get('SELECT active FROM users WHERE id=?', patient)?.active !== 1) return null;
    const phone = open(row);
    if (!phonePattern.test(phone) || destination(phone) !== row.phone_hash) return null;
    return { phone, hash: row.phone_hash, masked: '•••• ' + phone.slice(-4), verifiedAt: row.verified_at };
  }

  function demoDestination(row) {
    if (!config.hold || !config.enabled || !permitsDemoWhatsApp || !row?.mobile_synthetic ||
        !row.phone_hash || row.phone_hash !== row.mobile_hash || row.policy !== config.policy ||
        !['pending', 'verified'].includes(row.state) ||
        db.get('SELECT active FROM users WHERE id=?', row.patient_id)?.active !== 1) return null;
    const phone = open(row);
    if (!permitsDemoWhatsApp(phone) || destination(phone) !== row.phone_hash) return null;
    return { phone, hash: row.phone_hash, masked: '•••• ' + phone.slice(-4), verifiedAt: row.verified_at };
  }

  const matchesDestination = (phone, expected) => Boolean(config.key && phonePattern.test(phone) && destination(phone) === expected);
  return { setConsent, clearContact, channelVerified, verifiedDestination, demoDestination, matchesDestination, contact, destination, eligible, enqueueScheduledReminder, profile, optIn, withdraw, withdrawBySender, challenge, confirmPhone, enqueueReminder, isCurrent, payloadContext,
    event, update, startAttempt, finishAttempt, retryableConfirmation, accepted, receipt, button, maintenance };
}

module.exports = { whatsappRepository, providerId };
