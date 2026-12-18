'use strict';

const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const { HttpError } = require('../middleware/security');
const { createOutboundAgora, identifier, dialTimeoutMs, callbackFreeCallSeconds } = require('./outbound-agora');
const { outboundRepository, active, activeSql } = require('../db/outbound-voice');
const { callingWindow } = require('./reminder-time');
const { lifecycle: orgEvents, validDemoEvent } = require('./pstn-events');

const callbackStages = Object.keys(orgEvents);
const callStages = Object.values(orgEvents);
const outcomes = new Set(['confirmed','requested_reschedule','requested_cancellation','wrong_recipient','voicemail','opted_out','rejected']);
const requiresIdentity = new Set(['confirmed','requested_reschedule','requested_cancellation']);
const hour = 3600000;
const participantWaitMs = 15000;
const unknownLegQuarantineMs = dialTimeoutMs + callbackFreeCallSeconds * 1000 + 30000;
const validKey = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,100}$/.test(value);
const bearer = (header, expected) => {
  if (typeof header !== 'string' || !header.startsWith('Bearer ') || typeof expected !== 'string') return false;
  const received = Buffer.from(header.slice(7));
  const legitimate = Buffer.from(expected);
  return received.length === legitimate.length && timingSafeEqual(received, legitimate);
};

function createOutboundVoice({ db, appointments, contacts, registeredDestination, rtc, agora, config, transport, clock, logger, scheduling, permitsLive = (_phone, synthetic) => !synthetic }) {
  const repo = outboundRepository(db, clock, agora.avatarUid);
  const provider = createOutboundAgora({ agora, config, rtc, transport });
  const working = new Map();
  const digest = value => createHmac('sha256', config.secret).update(value).digest('hex');
  const toolToken = channel => digest('tool:' + channel);
  const languageDefault = Object.keys(config.languages)[0];
  const demoActivation = from => db.get(`SELECT min(occurred_at) AS at FROM audit_events
    WHERE event='pstn_demo_window_opened' AND subject_id=?`, String(from)).at;
  if (config.demoWindow && clock() < config.demoWindow.until) db.transaction(() => {
    const { from } = config.demoWindow;
    if (demoActivation(from) === null) db.run('INSERT INTO audit_events(event,subject_id,occurred_at) VALUES(?,?,?)',
      'pstn_demo_window_opened', String(from), Math.max(from, clock()));
  });
  function callingTime(patient, time, until) {
    return callingWindow(time, scheduling?.zone(patient) || config.timeZone, config.windowStart, config.windowEnd, until);
  }

  const allowedAt = (time, patient) => callingTime(patient, time, time + 1) === time;

  function destination(patient) {
    const target = registeredDestination?.(patient);
    if (!config.demoRecipients) return target || contacts.verifiedDestination(patient);
    if (!target?.synthetic || !config.demoRecipients.has(target.phone)) return null;
    // Bind consent to the demo destination without marking mobile ownership verified.
    return { ...target, verifiedAt: target.verifiedAt ?? 0 };
  }

  function setConsent(patient, target, language, enabled) {
    if (enabled && config.demoRecipients) {
      target = destination(patient);
      if (!target) throw new HttpError(409, 'Choose the allowlisted synthetic call destination.');
    }
    repo.setConsent(patient, target, config.policy, language || languageDefault, enabled);
  }

  function notificationStatus(patient) {
    const target = destination(patient);
    const preference = repo.preference(patient);
    const demoWindow = config.demoWindow;
    const demoAuthorized = Boolean(config.enabled && !config.emergencyStop && demoWindow && target?.phone === demoWindow.phone &&
      clock() >= demoWindow.from && clock() < demoWindow.until);
    return { enabled: config.enabled && !config.emergencyStop, dryRun: config.dryRun, verifiedNumber: target?.verifiedAt ? target.masked : null,
      demoAuthorized,
      optedIn: Boolean(preference?.enabled && target && preference.destination_hash === target.hash &&
        preference.destination_verified_at === target.verifiedAt && preference.consent_version === config.policy),
      consentAt: preference?.enabled ? preference.changed_at : null, policy: config.policy,
      language: preference?.language ?? languageDefault, languages: Object.keys(config.languages) };
  }

  function profile(patient) {
    return { ...notificationStatus(patient), calls: repo.history(patient) };
  }

  function consent(patient, { optedIn, version, language }) {
    if (optedIn === true && (!config.enabled || config.emergencyStop || version !== config.policy ||
        !Object.hasOwn(config.languages, language || ''))) throw new HttpError(409, 'Review the current voice consent and language.');
    db.transaction(() => {
      const target = optedIn ? destination(patient) : null;
      if (optedIn && !target) throw new HttpError(409, 'Verify your phone number before opting into reminder calls.');
      setConsent(patient, target, language, optedIn);
    });
    return profile(patient);
  }

  function demoEligible(job, appointment, target) {
    const window = config.demoWindow;
    const now = clock();
    const kind = job?.confirmation_call ? 'confirmation' : 'reminder';
    const activated = window ? demoActivation(window.from) : null;
    return Boolean(window && now >= window.from && now < window.until && target?.synthetic && target.phone === window.phone &&
      activated !== null &&
      job?.channel === 'voice' && kind === window.kind && job.booking_id === appointment.id &&
      job.due_at >= window.from && job.due_at < window.until && scheduling.activeBooking(job) &&
      db.get('SELECT 1 FROM appointments WHERE id=? AND created_at>=? AND created_at<?', appointment.id, activated, window.until));
  }

  function eligible(bookingId, live = !config.dryRun, job = null) {
    if (!config.enabled || config.emergencyStop) throw new HttpError(503, 'Outbound calling is disabled.');
    const appointment = appointments.find(bookingId);
    if (!appointment || appointment.status !== 'scheduled' || appointment.startsAt <= clock()) {
      throw new HttpError(409, 'This appointment is unavailable for reminders.');
    }
    const target = destination(appointment.patientId);
    const preferences = repo.preference(appointment.patientId);
    const authorized = config.demoRecipients ? demoEligible(job, appointment, target) :
      target?.verifiedAt && (!live || permitsLive(target.phone, target.synthetic));
    if (!authorized || !preferences?.enabled || preferences.consent_version !== config.policy ||
        target.hash !== preferences.destination_hash || target.verifiedAt !== preferences.destination_verified_at ||
        !Object.hasOwn(config.languages, preferences.language)) {
      throw new HttpError(409, 'Current voice-call consent and a verified destination are required.');
    }
    if ((live && !config.liveReady) || (config.countries.length && !config.countries.some(prefix => target.phone.startsWith(prefix)))) {
      throw new HttpError(409, 'Calling is unavailable for this destination.');
    }
    return { appointment, target, preferences };
  }

  function callContext(item, dispatch = false) {
    const scheduled = scheduling?.delivery('voice', item.id, dispatch);
    if (scheduled && !scheduled.allowed) throw new HttpError(409, 'This reminder is no longer eligible.');
    if (item.demo_window_start !== (config.demoWindow?.from ?? null)) throw new HttpError(409, 'Call authorization expired.');
    const demoJob = config.demoWindow ? scheduling.voiceJob(item.id) : null;
    const context = eligible(item.booking_id, !item.dry_run, demoJob);
    if (item.dry_run !== Number(config.dryRun) || item.slot_id !== context.appointment.slotId ||
        item.destination_hash !== context.target.hash || item.destination_verified_at !== context.target.verifiedAt ||
        item.language !== context.preferences.language || item.stopped_at || item.deadline_at <= clock() ||
        (item.kind === 'test' && !config.testNumbers.includes(context.target.phone))) {
      throw new HttpError(409, 'This reminder is no longer eligible.');
    }
    return context;
  }

  function preview(session, bookingId, confirmation = null) {
    return db.transaction(() => {
      const { appointment, target, preferences } = eligible(bookingId);
      if (!config.testNumbers.includes(target.phone)) throw new HttpError(403, 'The verified destination is outside the test allowlist.');
      if (!allowedAt(clock(), appointment.patientId)) throw new HttpError(409, 'The calling window is closed in the patient’s time zone.');
      const now = clock();
      const time = Math.floor(now / 120000);
      const sign = window => digest(JSON.stringify(['manual', session.id, appointment.id, appointment.slotId,
        target.hash, target.verifiedAt, config.dryRun, preferences.language, window]));
      if (confirmation !== null) {
        if (![time, time - 1].some(window => bearer('Bearer ' + confirmation, sign(window)))) {
          throw new HttpError(403, 'The test call preview expired. Review it again.');
        }
        const key = 'test:' + appointment.id + ':' + appointment.slotId + ':' + Number(config.dryRun);
        return repo.publicCall(repo.queue(appointment, target, preferences, 'test', key, session.user.id, now, config.dryRun));
      }
      return { bookingId, startsAt: appointment.startsAt, doctor: appointment.doctorName, maskedDestination: target.masked,
        dryRun: config.dryRun, confirmation: sign(time) };
    });
  }

  function enqueueReminder({ bookingId, dueAt, idempotencyKey }) {
    if (!validKey(idempotencyKey) || !Number.isSafeInteger(dueAt) || dueAt < clock()) throw new HttpError(400, 'Invalid reminder.');
    return db.transaction(() => {
      const { appointment, target, preferences } = eligible(bookingId);
      if (dueAt >= appointment.startsAt) throw new HttpError(409, 'Reminder must precede the appointment.');
      const revision = db.get(`SELECT max(id) AS n FROM appointment_history WHERE appointment_id=?`, appointment.id).n;
      return repo.publicCall(repo.queue(appointment, target, preferences, 'reminder',
        'reminder:' + appointment.id + ':' + revision + ':' + idempotencyKey, null, dueAt, config.dryRun));
    });
  }

  function enqueueScheduledReminder({ bookingId, dueAt, idempotencyKey, expiresAt, confirmationCall = false }) {
    if (!validKey(idempotencyKey) || !idempotencyKey.startsWith('p8:') ||
        !Number.isSafeInteger(dueAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= Math.max(dueAt, clock())) {
      throw new HttpError(400, 'Invalid scheduled voice reminder.');
    }
    const demoJob = config.demoWindow ? scheduling.voiceJobByKey(idempotencyKey) : null;
    const { appointment, target, preferences } = eligible(bookingId, !config.dryRun, demoJob);
    if (config.demoWindow) {
      if (Boolean(demoJob.confirmation_call) !== confirmationCall) throw new HttpError(409, 'Call purpose changed.');
      expiresAt = Math.min(expiresAt, config.demoWindow.until);
    }
    if (expiresAt >= appointment.startsAt) throw new HttpError(409, 'Reminder must precede the appointment.');
    const key = confirmationCall ? 'confirmation:' + bookingId : 'reminder:' + bookingId + ':' + idempotencyKey;
    return repo.publicCall(repo.queue(appointment, target, preferences, 'reminder', key, null, dueAt, config.dryRun,
      expiresAt, confirmationCall, config.demoWindow?.from ?? null));
  }

  function verify(patient, id) {
    return db.transaction(() => {
      const item = repo.find(id);
      if (!item || item.patient_id !== patient) throw new HttpError(404, 'Reminder call not found.');
      callContext(item);
      repo.verify(patient, id);
      return profile(patient);
    });
  }

  function callTool(header, body, record) {
    if (!config.enabled || config.dryRun || config.emergencyStop) throw new HttpError(404, 'Not found.');
    if (!body || typeof body.channel !== 'string' || !/^cityhealth-reminder-[a-f0-9]{32}$/.test(body.channel) ||
        typeof body.requestId !== 'string' || !identifier.test(body.requestId) ||
        !bearer(header, toolToken(body.channel))) throw new HttpError(403, 'Invalid reminder tool authorization.');
    return db.transaction(() => {
      const attempt = repo.byChannel(body.channel);
      const item = attempt && repo.find(attempt.call_id);
      if (!item || !attempt.dialed_at || !attempt.provider_id || attempt.closed_at || attempt.lease_until <= clock() ||
          !['agent_active', 'stopping'].includes(item.status)) throw new HttpError(409, 'Reminder call has ended.');
      if (attempt.callback_free && (!config.callbackFree || attempt.pstn_verified_at === null)) {
        throw new HttpError(409, 'PSTN participation is not verified.');
      }
      const previous = db.get('SELECT action FROM outbound_voice_tools WHERE attempt_id=? AND request_id=?', attempt.id, body.requestId);
      if (record && previous) {
        if (body.outcome !== previous.action) throw new HttpError(409, 'Tool request already used.');
        return { recorded: previous.action };
      }
      if (attempt.callback_free) callContext(item);
      const optOut = record && body.outcome === 'opted_out';
      const { appointment } = optOut ? { appointment: null } : callContext(item);
      const demoVerified = item.demo_window_start !== null && item.status === 'agent_active' && !item.stopped_at;
      const verified = Boolean(item.verified_at || demoVerified);
      if (!record) {
        if (!verified) return { verified: false, instruction: 'Ask the caller to confirm this call in their signed-in CityHealth dashboard.' };
        const timeZone = scheduling?.zone(item.patient_id) || config.timeZone;
        return { verified: true, doctor: appointment.doctorName,
          appointment: new Intl.DateTimeFormat(item.language, { dateStyle: 'full', timeStyle: 'short', timeZone })
            .format(appointment.startsAt), timeZone, consultationType: 'Online consultation',
          time: new Intl.DateTimeFormat(item.language, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone })
            .format(appointment.startsAt), minutesRemaining: Math.max(1, Math.round((appointment.startsAt - clock()) / 60000)),
          purpose: item.confirmation_call ? 'booking_confirmation' : 'appointment_reminder',
          dashboard: config.publicOrigin + '/dashboard' };
      }
      if (!outcomes.has(body.outcome) || (requiresIdentity.has(body.outcome) && !verified)) {
        throw new HttpError(403, 'This response requires a verified participant.');
      }
      if (item.outcome && body.outcome !== 'opted_out') throw new HttpError(409, 'An outcome is already recorded.');
      db.run('INSERT INTO outbound_voice_tools VALUES(?,?,?)', attempt.id, body.requestId, body.outcome);
      db.run('UPDATE outbound_voice_calls SET outcome=?,updated_at=? WHERE id=?', body.outcome, clock(), item.id);
      if (body.outcome === 'confirmed' && !item.confirmation_call && !demoVerified) {
        db.run('INSERT INTO outbound_voice_attendance VALUES(?,?) ON CONFLICT DO NOTHING', item.id, clock());
      }
      const preferences = optOut ? repo.preference(item.patient_id) : null;
      if (optOut && preferences?.destination_hash === item.destination_hash &&
          preferences.destination_verified_at === item.destination_verified_at) {
        repo.setConsent(item.patient_id, null, config.policy, item.language, false, attempt.callback_free ? item.id : null);
      }
      // Keep a brief window for a spoken goodbye before the worker requests hangup.
      db.run('UPDATE outbound_voice_calls SET stopped_at=coalesce(stopped_at,?) WHERE id=?', clock() + 4000, item.id);
      repo.audit(item.patient_id, null, item.id, 'outcome_' + body.outcome);
      return { recorded: body.outcome, dashboard: config.publicOrigin + '/dashboard' };
    });
  }

  function joinedState(cause, status) {
    if (cause === 'USER_BUSY') return { status: 'busy', outcome: 'busy' };
    if (cause === 'NO_ANSWER' || cause === 'NO_USER_RESPONSE') return { status: 'no_answer', outcome: 'no_answer' };
    if (cause === 'CALL_REJECTED') return { status: 'failed', outcome: 'rejected' };
    if (cause === 'NORMAL_CLEARING' && ['answered','agent_active','stopping'].includes(status)) {
      return { status: 'completed', outcome: 'unknown' };
    }
    return { status: 'failed', outcome: 'provider_failure' };
  }

  function gatewayEvent(header, body, strict = false) {
    if (config.callbackFree) throw new HttpError(404, 'Not found.');
    if (!config.relaySecret || !bearer(header, config.relaySecret)) throw new HttpError(403, 'Invalid gateway relay authorization.');
    if (strict && !config.demoRecipients) throw new HttpError(404, 'Not found.');
    if (strict && !validDemoEvent(body)) throw new HttpError(400, 'Invalid lifecycle event.');
    function reject(status) {
      if (strict) throw new HttpError(status, 'Lifecycle event rejected.');
    }
    if (!body || !Object.hasOwn(orgEvents, body.event) || body.direction !== 'outbound' || body.appid !== agora.appId ||
        !Number.isSafeInteger(body.timestamp) || Math.abs(body.timestamp * 1000 - clock()) > 6 * hour) return reject(400);
    db.transaction(() => {
      const attempt = (typeof body.channel === 'string' && repo.byChannel(body.channel)) ||
        (typeof body.callid === 'string' && identifier.test(body.callid) && repo.byProvider(body.callid));
      const item = attempt && repo.find(attempt.call_id);
      if (!item || attempt.callback_free || !attempt.dialed_at || (strict && item.demo_window_start === null) ||
          (body.channel && body.channel !== attempt.channel) || (body.uid && String(body.uid) !== String(attempt.pstn_uid)) ||
          typeof body.to !== 'string' || !contacts.matchesDestination(body.to, item.destination_hash) ||
          body.from !== config.sip.callerId || (attempt.provider_id && body.callid && attempt.provider_id !== body.callid)) return reject(404);
      if (item.demo_window_start !== null && body.event === 'agora_bridge_start' &&
          (!body.callid || body.channel !== attempt.channel || String(body.uid) !== String(attempt.pstn_uid))) return reject(404);
      if (body.callid && (!identifier.test(body.callid) || (repo.byProvider(body.callid)?.id ?? attempt.id) !== attempt.id)) return reject(404);
      const demo = item.demo_window_start !== null && strict;
      if (demo && body.callid && !attempt.provider_id &&
          (body.channel !== attempt.channel || String(body.uid) !== String(attempt.pstn_uid))) return reject(404);
      const eventIdentity = demo ? [attempt.id, body.event] : [attempt.id, body.event, body.timestamp, body.callid || ''];
      const key = createHash('sha256').update(JSON.stringify(eventIdentity)).digest('hex');
      if (demo) {
        if (db.get('SELECT 1 FROM outbound_voice_states WHERE event_key=?', key)) return;
        if (body.timestamp < Math.floor(attempt.dialed_at / 1000) || body.timestamp * 1000 > clock() + 30_000) return reject(409);
        const stage = callbackStages.indexOf(body.event);
        const current = callStages.indexOf(item.status);
        const recovering = ['unknown', 'cancelled'].includes(item.status) && Boolean(body.callid);
        if ((!active.includes(item.status) && !recovering) ||
            (current > stage && !(body.event === 'call_answered' && !attempt.provider_id))) return reject(409);
      }
      if (attempt.closed_at && !['unknown','cancelled'].includes(item.status)) return reject(409);
      const inserted = db.run(`INSERT INTO outbound_voice_states(call_id,attempt_id,state,occurred_at,event_key)
        VALUES(?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING`, item.id, attempt.id, body.event, body.timestamp * 1000, key);
      if (!inserted.changes) return;
      logger.info?.('CityHealth PSTN lifecycle', { callId: item.id, attempt: attempt.number,
        event: body.event, providerCallId: body.callid || attempt.provider_id || null });
      if (body.callid && !attempt.provider_id) {
        db.run('UPDATE outbound_voice_attempts SET provider_id=? WHERE id=?', body.callid, attempt.id);
      }
      if (body.event === 'call_hangup') {
        db.run('UPDATE outbound_voice_attempts SET pstn_ended=1,next_poll_at=0 WHERE id=?', attempt.id);
        if (active.includes(item.status) || item.status === 'unknown') {
          const end = item.stopped_at && !item.outcome ? { status: 'cancelled', outcome: 'unknown' } : joinedState(body.hangup_cause, item.status);
          terminal(item, attempt, end.status, end.outcome);
        }
      } else if (body.event === 'agora_bridge_end') {
        if (active.includes(item.status)) {
          repo.stop(item.id);
          repo.change(item.id, 'stopping');
        }
      } else {
        if (!item.stopped_at) repo.progress(item, orgEvents[body.event]);
        if (attempt.closed_at && body.callid) {
          db.run('UPDATE outbound_voice_attempts SET closed_at=NULL,pstn_ended=0,next_poll_at=0 WHERE id=?', attempt.id);
        }
      }
    });
  }

  function terminal(item, attempt, status, outcome) {
    const canRetry = item.kind === 'reminder' && !item.confirmation_call && item.demo_window_start === null &&
      !item.outcome && !item.stopped_at && ['busy','no_answer'].includes(status) &&
      attempt.number < config.maxAttempts && clock() + 15 * 60000 < item.deadline_at && !config.emergencyStop;
    if (canRetry) {
      db.run('UPDATE outbound_voice_calls SET due_at=?,verified_at=NULL WHERE id=?', clock() + 15 * 60000, item.id);
      repo.change(item.id, 'queued');
    } else repo.change(item.id, status, item.outcome || outcome);
  }

  async function start(attempt, dialDeadline) {
    const item = repo.find(attempt.call_id);
    if (item.dry_run) {
      db.transaction(() => {
        repo.change(item.id, 'dry_run');
        db.run('UPDATE outbound_voice_attempts SET closed_at=?,pstn_ended=1,agent_stopped=1 WHERE id=?', clock(), attempt.id);
      });
      return;
    }
    let agentId;
    try { callContext(item, true); } catch {
      db.transaction(() => {
        repo.change(item.id, 'cancelled');
        db.run('UPDATE outbound_voice_attempts SET closed_at=?,pstn_ended=1,agent_stopped=1 WHERE id=?', clock(), attempt.id);
      });
      return;
    }
    try {
      agentId = await provider.startAgent(attempt, item.language, toolToken(attempt.channel), attempt.lease_until,
        Boolean(item.confirmation_call), item.demo_window_start !== null);
      logger.info?.('CityHealth outbound agent started', { callId: item.id, attempt: attempt.number, agentId });
      db.run('UPDATE outbound_voice_attempts SET agent_id=?,next_poll_at=? WHERE id=?', agentId, clock(), attempt.id);
    } catch {
      // The engine may have started the agent despite a lost response. Reconcile by channel without dialing.
      repo.change(item.id, 'failed', 'provider_failure');
      repo.stop(item.id);
      return;
    }
    await dialIfReady(repo.attempt(attempt.id), dialDeadline);
  }

  async function dialIfReady(attempt, dialDeadline = attempt.created_at + 45000) {
    const item = repo.find(attempt.call_id);
    let context;
    let status;
    try {
      callContext(item, true);
      if (!allowedAt(clock(), item.patient_id) || clock() > dialDeadline) throw new HttpError(409, 'Calling window ended.');
      status = await provider.queryAgent(attempt.agent_id);
      context = callContext(repo.find(item.id), true);
    } catch (error) {
      repo.change(item.id, error instanceof HttpError ? 'cancelled' : 'failed',
        error instanceof HttpError ? null : 'provider_failure');
      return;
    }
    if (status === 'STARTING' || status === 'IDLE') {
      db.run('UPDATE outbound_voice_attempts SET next_poll_at=? WHERE id=?', clock() + 2000, attempt.id);
      return;
    }
    if (status !== 'RUNNING') {
      repo.change(item.id, 'failed', 'provider_failure');
      return;
    }
    if (!allowedAt(clock(), item.patient_id)) {
      repo.change(item.id, 'cancelled');
      return;
    }
    const reserved = db.transaction(() => {
      const now = clock();
      const rate = db.get('SELECT count(*) AS n FROM outbound_voice_attempts WHERE dialed_at>?', now - 1000).n;
      if (rate >= config.cps) {
        db.run('UPDATE outbound_voice_attempts SET next_poll_at=? WHERE id=?', now + 1000, attempt.id);
        return false;
      }
      const claimed = db.run(`UPDATE outbound_voice_attempts SET dialed_at=?,next_poll_at=?
        WHERE id=? AND dialed_at IS NULL AND closed_at IS NULL`, now, now + 3000, attempt.id);
      if (!claimed.changes) return false;
      repo.progress(item, 'initiated');
      return true;
    });
    if (!reserved) return;
    try {
      const response = await provider.dial(attempt, context.target.phone, attempt.lease_until);
      db.transaction(() => {
        const latest = repo.attempt(attempt.id);
        const call = repo.find(item.id);
        if (response?.success === true && typeof response.callid === 'string' && identifier.test(response.callid)) {
          if (latest.provider_id && latest.provider_id !== response.callid) throw new Error('Conflicting provider identity');
          if (latest.callback_free) {
            db.run('UPDATE outbound_voice_attempts SET provider_id=?,provider_accepted_at=?,next_poll_at=0 WHERE id=?',
              response.callid, clock(), attempt.id);
            logger.info?.('CityHealth PSTN submission accepted', { callId: call.id, attempt: attempt.number });
          } else {
            db.run('UPDATE outbound_voice_attempts SET provider_id=? WHERE id=?', response.callid, attempt.id);
            if (!call.stopped_at) repo.progress(call, 'answered');
            logger.info?.('CityHealth PSTN call connected', { callId: call.id, attempt: attempt.number, providerCallId: response.callid });
          }
        } else if (response?.success === false && !latest.provider_id &&
            (!latest.callback_free || (typeof response.reason === 'string' && response.reason.trim() && !response.callid))) {
          db.run('UPDATE outbound_voice_attempts SET pstn_ended=1 WHERE id=?', attempt.id);
          const outcome = response.reason === 'Busy' ? 'busy' : 'provider_failure';
          terminal(call, latest, outcome === 'busy' ? 'busy' : 'failed', outcome);
        } else throw new Error('Unrecognized PSTN response');
      });
      const accepted = repo.attempt(attempt.id);
      if (accepted.callback_free && accepted.provider_id) await verifyParticipant(accepted);
    } catch (error) {
      logger.warn('CityHealth PSTN request failed', { callId: item.id, attempt: attempt.number,
        httpStatus: Number.isInteger(error.status) && error.status > 0 ? error.status : null });
      db.transaction(() => {
        const latest = repo.attempt(attempt.id);
        const call = repo.find(item.id);
        if (latest.pstn_ended || !active.includes(call.status) || latest.provider_id) return;
        if (error.status === 401 || error.status === 403) {
          db.run('UPDATE outbound_voice_attempts SET pstn_ended=1 WHERE id=?', attempt.id);
          repo.change(item.id, 'failed', 'provider_failure');
        } else repo.change(item.id, 'unknown', 'unknown');
        repo.stop(item.id);
      });
    }
  }

  function participantCandidate(attempt, item) {
    if (!config.callbackFree || !attempt.provider_id || attempt.provider_accepted_at === null || attempt.closed_at ||
        (attempt.pstn_verified_at === null && clock() >= attempt.provider_accepted_at + participantWaitMs) ||
        attempt.lease_until <= clock() || !['initiated', 'agent_active'].includes(item.status) ||
        item.demo_window_start === null || !item.confirmation_call) throw new HttpError(409, 'Call authorization expired.');
    return callContext(item);
  }

  async function verifyParticipant(attempt) {
    try {
      participantCandidate(attempt, repo.find(attempt.call_id));
      const present = await provider.pstnParticipantPresent(attempt, clock());
      db.transaction(() => {
        const latest = repo.attempt(attempt.id);
        const item = repo.find(attempt.call_id);
        participantCandidate(latest, item);
        if (!present && latest.pstn_verified_at !== null) {
          throw new HttpError(409, 'PSTN participant is absent.');
        }
        if (present && latest.pstn_verified_at === null) {
          db.run('UPDATE outbound_voice_attempts SET pstn_verified_at=? WHERE id=?', clock(), latest.id);
          repo.progress(item, 'agent_active');
        }
        db.run('UPDATE outbound_voice_attempts SET next_poll_at=? WHERE id=?', clock() + (present ? 5000 : 2000), latest.id);
      });
    } catch (error) {
      logger.warn('CityHealth RTC participation could not be verified', { callId: attempt.call_id,
        httpStatus: Number.isInteger(error.status) && !(error instanceof HttpError) && error.status > 0 ? error.status : null });
      db.transaction(() => {
        const item = repo.find(attempt.call_id);
        if (!active.includes(item.status)) return;
        repo.change(item.id, 'stopping', item.outcome || 'unknown');
        repo.stop(item.id);
      });
      await cleanup(repo.attempt(attempt.id));
    }
  }

  async function cleanup(attempt) {
    const now = clock();
    let ended = Boolean(attempt.pstn_ended || !attempt.dialed_at);
    let stopped = Boolean(attempt.agent_stopped);
    if (!ended && attempt.provider_id) {
      try { ended = await provider.end(attempt.provider_id); } catch { /* Keep the attempt open for cleanup. */ }
      if (!ended) logger.warn('CityHealth reminder gateway cleanup will be retried.');
    }
    if (!ended && !attempt.callback_free && now >= attempt.lease_until + 30000) ended = true;
    try {
      if (!stopped && attempt.agent_id) {
        const state = await provider.queryAgent(attempt.agent_id);
        stopped = ['STOPPED','FAILED'].includes(state);
        if (!stopped) await provider.stopAgent(attempt.agent_id);
      } else if (!stopped) {
        const ids = await provider.findAgents(attempt.channel);
        if (ids.length) await Promise.all(ids.map(id => provider.stopAgent(id)));
        stopped = ids.length === 0 && now - attempt.created_at >= 20000;
      }
    } catch { logger.warn('CityHealth reminder agent cleanup will be retried.'); }
    const latest = repo.attempt(attempt.id);
    if (!ended && latest.pstn_ended) ended = true;
    const expiredUnverified = !ended && stopped && attempt.callback_free && !attempt.provider_id &&
      now >= attempt.dialed_at + unknownLegQuarantineMs;
    const closed = stopped && (ended || expiredUnverified);
    db.run(`UPDATE outbound_voice_attempts SET pstn_ended=?,agent_stopped=?,next_poll_at=?,closed_at=?,pstn_expired_unverified_at=? WHERE id=?`,
      Number(ended), Number(stopped), now + 5000, closed ? now : null, expiredUnverified ? now : null, attempt.id);
    if (closed) {
      const item = repo.find(attempt.call_id);
      if (item.status === 'stopping') {
        const state = item.outcome === 'unknown' ? 'unknown' : item.outcome ? 'completed' : 'cancelled';
        repo.change(item.id, state, item.outcome || 'unknown');
      }
      logger.info?.(expiredUnverified ? 'CityHealth unknown PSTN leg quarantine expired without termination evidence' :
        'CityHealth outbound resources closed', { callId: item.id, attempt: attempt.number });
    }
  }

  async function maintain(attempt, restart) {
    const item = repo.find(attempt.call_id);
    let allowed = true;
    try { callContext(item); } catch { allowed = false; }
    const timedOut = clock() >= attempt.lease_until;
    if (restart || !active.includes(item.status) || timedOut ||
        (!allowed && (!item.stopped_at || item.stopped_at <= clock() || config.emergencyStop))) {
      if (active.includes(item.status) && item.status !== 'stopping') {
        repo.change(item.id, 'stopping', timedOut || restart ? 'unknown' : null);
      }
      await cleanup(attempt);
    } else if (!attempt.dialed_at && attempt.agent_id && allowed) {
      await dialIfReady(attempt);
    } else if (!attempt.dialed_at && !attempt.agent_id && clock() - attempt.created_at > 20000) {
      repo.change(item.id, 'unknown', 'unknown');
      await cleanup(attempt);
    } else if (attempt.agent_id && attempt.dialed_at && allowed) {
      if (attempt.callback_free) {
        await verifyParticipant(attempt);
        if (!['initiated', 'agent_active'].includes(repo.find(item.id).status)) return;
      }
      try {
        const status = await provider.queryAgent(attempt.agent_id);
        if (['STOPPED','FAILED'].includes(status)) {
          repo.change(item.id, 'failed', 'provider_failure');
          await cleanup({ ...repo.attempt(attempt.id), agent_stopped: 1 });
        }
      } catch { logger.warn('CityHealth reminder agent status is unavailable.'); }
      if (!attempt.callback_free) {
        db.run('UPDATE outbound_voice_attempts SET next_poll_at=? WHERE id=? AND closed_at IS NULL', clock() + 5000, attempt.id);
      }
    }
  }

  function once(attempt, work) {
    if (working.has(attempt.id)) return working.get(attempt.id);
    const job = Promise.resolve().then(work).catch(() => {
      logger.warn('CityHealth outbound reminder maintenance will be retried.');
    }).finally(() => working.delete(attempt.id));
    working.set(attempt.id, job);
    return job;
  }

  async function tick({ restart = false } = {}) {
    const now = clock();
    if (config.emergencyStop) {
      db.transaction(() => {
        const calls = db.all("SELECT id FROM outbound_voice_calls WHERE status='queued'");
        for (const call of calls) repo.change(call.id, 'cancelled');
      });
    }
    const pending = db.all(`SELECT a.* FROM outbound_voice_attempts a JOIN outbound_voice_calls c ON c.id=a.call_id
      WHERE a.closed_at IS NULL AND (?=1 OR a.next_poll_at<=? OR c.stopped_at<=?) LIMIT 30`, Number(restart), now, now)
      .map(attempt => once(attempt, () => maintain(attempt, restart)));
    if (!restart && config.enabled && !config.emergencyStop) {
      const allowScheduled = !scheduling || scheduling.liveDispatch();
      const due = db.all(`SELECT c.id FROM outbound_voice_calls c WHERE c.status='queued' AND c.due_at<=? AND c.demo_window_start IS ?
        AND (?=1 OR NOT EXISTS (SELECT 1 FROM reminder_jobs j WHERE j.voice_id=c.id)) ORDER BY c.due_at LIMIT 30`,
      now, config.demoWindow?.from ?? null, Number(allowScheduled));
      for (const { id } of due) {
        const claimed = db.transaction(() => {
          const item = repo.find(id);
          if (item.status !== 'queued') return null;
          const guard = scheduling?.delivery('voice', id);
          if (guard?.defer) return null;
          try { callContext(item, true); } catch {
            repo.change(id, 'cancelled');
            return null;
          }
          if (!allowedAt(now, item.patient_id)) {
            const next = callingTime(item.patient_id, now, item.deadline_at);
            if (item.kind === 'test' || next === null) repo.change(id, 'cancelled');
            else db.run('UPDATE outbound_voice_calls SET due_at=? WHERE id=?', next, id);
            return null;
          }
          return repo.claim(item, config);
        });
        if (claimed) pending.push(once(claimed, () => start(claimed, now + 45000)));
      }
    }
    await Promise.all(pending);
  }

  return { profile, notificationStatus, consent, setConsent, policy: config.policy, preview, verify, gatewayEvent, callTool, enqueueReminder, enqueueScheduledReminder, eligible, callingTime, tick,
    adminStatus: id => { const item = repo.find(id); return item?.kind === 'test' ? repo.publicCall(item) : null; } };
}

module.exports = { createOutboundVoice };
