'use strict';

const { HttpError } = require('../middleware/security');
const { projecting } = require('../db/reminders');
const { zoneName } = require('./reminder-time');

function createReminders({ db, repo, clock, config, whatsapp, voice, whatsappConfig, voiceConfig }) {
  const availableZones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const providerStatus = 'j.delivery_state';

  function decision(job, now = clock()) {
    if (!repo.activeBooking(job)) return { status: 'obsolete', reason: 'appointment_changed' };
    if (job.expires_at <= now) return { status: 'expired', reason: 'window_expired' };
    if (job.channel === 'voice') {
      if (!job.confirmation_call && repo.confirmed(job.revision).at !== null) return { status: 'suppressed', reason: 'attendance_confirmed' };
      if (!voiceConfig.enabled || voiceConfig.emergencyStop) return { status: 'suppressed', reason: 'provider_disabled' };
      let allowed = false;
      try { voice.eligible(job.booking_id, !config.dryRun && !voiceConfig.dryRun, job); allowed = true; }
      catch (error) { if (!(error instanceof HttpError)) throw error; }
      if (!allowed) return { status: 'suppressed', reason: 'voice_ineligible' };
      const next = voice.callingTime(job.patient_id, now, job.expires_at);
      if (next === null) return { status: 'suppressed', reason: 'quiet_hours' };
      if (next > now) return { status: 'pending', reason: 'quiet_hours', next };
    } else {
      if (config.demoVoiceOnly || !whatsappConfig.enabled || (job.kind === 'reminder' && !config.standardWhatsApp)) {
        return { status: 'suppressed', reason: 'provider_disabled' };
      }
      if (!whatsapp.repo.verifiedDestination(job.patient_id)) return { status: 'suppressed', reason: 'verified_consent_required' };
      if (!whatsappConfig.dryRun && !config.dryRun && !whatsappConfig.templates[job.kind]?.definition) {
        return { status: 'suppressed', reason: 'template_unavailable' };
      }
    }
    return { status: 'eligible' };
  }

  function dispatch(id) {
    db.transaction(() => {
      const job = repo.claimed(id);
      if (!job) return;
      if (!repo.enabled()) {
        repo.finish(id, 'pending', 'scheduler_paused');
        return;
      }
      const result = decision(job);
      if (result.status !== 'eligible') {
        repo.finish(id, result.status, result.reason, result.next);
        if (result.status === 'pending' && result.reason === 'quiet_hours') {
          // A time-based deferral is not a failed attempt.
          db.run('UPDATE reminder_jobs SET attempts=attempts-1 WHERE id=?', id);
        }
        return;
      }
      if (config.dryRun) {
        repo.finish(id, 'dry_run', 'no_provider_enqueue');
        return;
      }
      const input = { kind: job.kind, bookingId: job.booking_id, idempotencyKey: job.event_key,
        dueAt: clock(), expiresAt: job.expires_at };
      if (job.channel === 'voice') repo.queue(job, voice.enqueueScheduledReminder({ ...input, confirmationCall: Boolean(job.confirmation_call) }).id);
      else repo.queue(job, whatsapp.repo.enqueueScheduledReminder(input));
    });
  }

  function tick() {
    if (!repo.begin()) return { processed: 0 };
    let processed = 0;
    while (processed < config.batch) {
      const lease = repo.claim();
      if (!lease) break;
      processed++;
      if (lease.exhausted) continue;
      try { dispatch(lease.id); } catch {
        db.transaction(() => {
          const job = repo.claimed(lease.id);
          if (!job) return;
          const retryAt = clock() + Math.min(120000, 5000 * 2 ** (job.attempts - 1));
          if (job.attempts >= config.maxAttempts || retryAt >= job.expires_at) repo.finish(job.id, 'failed', 'dispatch_failed');
          else repo.finish(job.id, 'pending', 'dispatch_retry', retryAt);
        });
      }
    }
    return { processed };
  }

  function bookingStatus(booking, patient, plan = false) {
    const now = clock();
    return repo.bookingJobs(booking, patient, plan).map(job => {
      const kind = job.confirmation_call ? 'confirmationCall' : job.kind;
      const result = decision(job, Math.max(now, job.next_at));
      const simulated = config.dryRun || (job.channel === 'voice' ? voiceConfig.dryRun : whatsappConfig.dryRun);
      const template = job.channel === 'whatsapp' && !simulated ? whatsapp.templateStatus(job.kind) : null;
      if (job.status === 'queued' && job.delivery_state && job.delivery_state !== 'queued') {
        return { kind, state: job.delivery_state, dueAt: job.next_at, simulated };
      }
      let state = job.status;
      if (state === 'pending' || state === 'leased' || state === 'queued') {
        if (!repo.enabled()) state = 'disabled';
        else if (result.status !== 'eligible' && result.status !== 'pending') {
          state = result.reason === 'provider_disabled' ? 'disabled' : result.reason === 'template_unavailable' ?
            'template_unavailable' : result.status;
        } else if (template && template !== 'approved') state = template;
        else state = simulated ? 'dry_run' : state === 'queued' ? 'queued' : 'scheduled';
      }
      return { kind, state, dueAt: result.next ?? job.next_at, simulated };
    });
  }

  function profile(patient) {
    const upcoming = db.all(`SELECT r.booking_id AS bookingId,r.starts_at AS startsAt,r.follow_up AS followUp,
      a.follow_up_from AS followUpFor,coalesce(u.display_name,'') AS doctor,
      (SELECT min(confirmed_at) FROM reminder_attendance WHERE revision=r.revision) AS attendanceAt
      FROM reminder_revisions r JOIN appointments a ON a.id=r.booking_id JOIN users u ON u.id=r.doctor_id
      WHERE r.patient_id=? AND r.active=1 AND a.status='scheduled' AND r.starts_at>? ORDER BY r.starts_at LIMIT 40`,
    patient, clock());
    const rows = db.all(projecting + ' WHERE r.patient_id=? AND r.active=1 AND r.starts_at>? ORDER BY j.due_at LIMIT 120', patient, clock());
    return { enabled: repo.enabled(), dryRun: config.dryRun, timeZone: repo.zone(patient) || voiceConfig.timeZone,
      timeZones: availableZones, appointments: upcoming.map(item => ({ ...item, followUp: Boolean(item.followUp),
        reminders: rows.filter(job => job.booking_id === item.bookingId)
          .map(job => ({ kind: job.confirmation_call ? 'confirmationCall' : job.kind, channel: job.channel, dueAt: job.due_at, nextAt: job.next_at,
            status: job.status, delivery: job.delivery_state })) })) };
  }

  function setZone(patient, value) {
    const name = zoneName(value);
    if (!name) throw new HttpError(400, 'Choose a valid time zone.');
    repo.setZone(patient, name);
    return profile(patient);
  }

  function admin() {
    const status = repo.control();
    const counts = db.get(`SELECT count(*) FILTER (WHERE j.status IN ('pending','leased','queued') AND
        coalesce(${providerStatus},'queued') IN ('queued','starting','sending','initiated','ringing','answered','agent_active','stopping')) AS pending,
      count(*) FILTER (WHERE j.status='failed' OR ${providerStatus} IN ('failed','unknown','no_answer','busy')) AS failed,
      count(*) FILTER (WHERE j.status IN ('suppressed','expired','obsolete') OR ${providerStatus} IN ('skipped','superseded','cancelled')) AS suppressed,
      count(*) FILTER (WHERE j.status='dry_run' OR ${providerStatus}='dry_run') AS dryRun
      FROM reminder_jobs j`);
    return { available: config.enabled, enabled: repo.enabled(), paused: Boolean(status.paused), dryRun: config.dryRun,
      policy: { offsets: config.offsets, standardWhatsApp: config.standardWhatsApp,
        windowStart: voiceConfig.windowStart, windowEnd: voiceConfig.windowEnd,
        defaultTimeZone: voiceConfig.timeZone, interval: config.interval, attempts: config.maxAttempts, batch: config.batch },
      counts, worker: { lastRunAt: status.last_run_at ?? null,
        healthy: status.heartbeat_at !== null && status.heartbeat_at + config.leaseMs > clock() } };
  }

  function preview() {
    const tally = {};
    const now = clock();
    for (const job of db.all(projecting + ` WHERE j.status='pending' AND j.next_at<=? AND j.expires_at>?
      ORDER BY j.next_at LIMIT ?`, now, now, config.batch)) {
      const result = decision(job);
      const key = result.status === 'eligible' ? 'eligible' : result.reason;
      tally[key] = (tally[key] || 0) + 1;
    }
    return { dryRun: true, candidateLimit: config.batch, counts: tally };
  }

  function pause(user, paused) {
    if (!config.enabled && !paused) throw new HttpError(409, 'The scheduler is disabled by deployment configuration.');
    repo.pause(user, paused);
    return admin();
  }

  return { operatingStatus: () => ({ enabled: repo.enabled(), dryRun: config.dryRun }), profile, bookingStatus, setZone, tick, confirm: repo.confirm, admin, pause, preview };
}

module.exports = { createReminders };
