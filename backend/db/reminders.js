'use strict';

const { randomUUID } = require('node:crypto');
const { HttpError } = require('../middleware/security');
const { reminderTimeline } = require('../services/reminder-time');

const planLimit = 100;
const projecting = `SELECT j.*,r.booking_id,r.patient_id,r.doctor_id,r.slot_id,r.starts_at,r.active
    FROM reminder_jobs j JOIN reminder_revisions r ON r.revision=j.revision`;

function reminderRepository(db, clock, config) {
  const owner = randomUUID();
  const control = () => db.get('SELECT * FROM reminder_control WHERE singleton=1');
  const revisionRows = `SELECT r.*,h.action FROM reminder_revisions r JOIN appointment_history h ON h.id=r.revision`;
  const current = booking => db.get(revisionRows + ' WHERE r.booking_id=? AND r.active=1', booking);
  const confirmed = revision => db.get(`SELECT min(confirmed_at) AS at,group_concat(source) AS sources
    FROM reminder_attendance WHERE revision=?`, revision);
  const zone = patient => db.get('SELECT time_zone FROM reminder_patient_zones WHERE patient_id=?', patient)?.time_zone;
  const enabled = () => config.enabled && !control().paused;
  const liveDispatch = () => enabled() && !config.dryRun;

  function acquire(now) {
    return db.run(`UPDATE reminder_control SET owner=?,owner_until=?,heartbeat_at=? WHERE singleton=1
      AND (owner=? OR owner_until IS NULL OR owner_until<=?)`, owner, now + config.leaseMs, now, owner, now).changes > 0;
  }

  function plan(revision, now) {
    for (const item of reminderTimeline(revision, config)) {
      const missed = item.missed || item.expiry <= now;
      const key = 'p8:' + revision.revision + ':' + item.kind + ':' + item.channel + ':' + item.offset;
      db.run(`INSERT INTO reminder_jobs(revision,kind,channel,offset_minutes,event_key,due_at,expires_at,next_at,status,reason,updated_at,confirmation_call)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, revision.revision, item.kind, item.channel, item.offset, key,
      item.due, item.expiry, item.due, missed ? 'expired' : 'pending', missed ? 'threshold_missed' : null, now, Number(Boolean(item.confirmationCall)));
    }
    db.run('UPDATE reminder_revisions SET planned=1 WHERE revision=?', revision.revision);
  }

  function bookingJobs(booking, patient, planNow = false) {
    if (planNow) db.transaction(() => {
      const revision = current(booking);
      if (revision?.patient_id === patient && !revision.planned && enabled()) plan(revision, clock());
    });
    return db.all(projecting + ` WHERE r.booking_id=? AND r.patient_id=? AND r.active=1 ORDER BY j.due_at,j.id`, booking, patient);
  }

  function begin() {
    return db.transaction(() => {
      const now = clock();
      if (!acquire(now)) return false;
      db.run('UPDATE reminder_control SET mode=?,last_run_at=? WHERE singleton=1', config.dryRun ? 'dry_run' : 'live', now);
      db.run(`UPDATE reminder_jobs SET status='expired',reason='window_expired',lease_owner=NULL,lease_until=NULL,updated_at=?
        WHERE status IN ('pending','leased') AND expires_at<=?`, now, now);
      if (!enabled()) return false;
      for (const revision of db.all(revisionRows + ' WHERE r.active=1 AND r.planned=0 ORDER BY r.revision LIMIT ?', planLimit)) {
        plan(revision, now);
      }
      return true;
    });
  }

  function finish(id, state, reason = null, next = null) {
    db.run(`UPDATE reminder_jobs SET status=?,reason=?,next_at=coalesce(?,next_at),lease_owner=NULL,lease_until=NULL,updated_at=?
      WHERE id=? AND status='leased' AND lease_owner=?`, state, reason, next, clock(), id, owner);
  }

  function claim() {
    return db.transaction(() => {
      const now = clock();
      if (!enabled() || !acquire(now)) return null;
      const item = db.get(`SELECT id,attempts FROM reminder_jobs WHERE next_at<=? AND expires_at>?
        AND (status='pending' OR (status='leased' AND lease_until<=?)) ORDER BY next_at,id LIMIT 1`, now, now, now);
      if (!item) return null;
      db.run(`UPDATE reminder_jobs SET status='leased',lease_owner=?,lease_until=?,attempts=attempts+1,updated_at=?
        WHERE id=?`, owner, now + config.leaseMs, now, item.id);
      if (item.attempts >= config.maxAttempts) {
        finish(item.id, 'failed', 'lease_attempt_limit');
        return { exhausted: true };
      }
      return { id: item.id };
    });
  }

  function claimed(id) {
    return db.get(projecting + ` WHERE j.id=? AND j.status='leased' AND j.lease_owner=? AND j.lease_until>?`, id, owner, clock());
  }

  function queue(job, providerId) {
    const key = job.channel === 'voice' ? 'voice_id' : 'whatsapp_id';
    db.run('UPDATE reminder_jobs SET ' + key + "=?,delivery_state='queued',delivered_update_at=? WHERE id=?",
      providerId, clock(), job.id);
    finish(job.id, 'queued');
  }

  function activeBooking(job) {
    return job.active === 1 && Boolean(db.get(`SELECT 1 FROM appointments a JOIN users p ON p.id=a.patient_id
      JOIN users d ON d.id=a.doctor_id WHERE a.id=? AND a.status='scheduled' AND a.patient_id=?
      AND a.doctor_id=? AND a.slot_id=? AND a.starts_at=? AND p.active=1 AND d.active=1`,
    job.booking_id, job.patient_id, job.doctor_id, job.slot_id, job.starts_at));
  }

  function delivery(channel, id, checkAttendance = true) {
    const column = channel === 'voice' ? 'voice_id' : 'whatsapp_id';
    const job = db.get(projecting + ' WHERE j.' + column + '=?', id);
    if (!job) return { allowed: true };
    if (!activeBooking(job) || job.status !== 'queued') return { allowed: false, reason: 'appointment_changed' };
    if (config.demoVoiceOnly && channel === 'whatsapp') return { allowed: false, reason: 'provider_disabled' };
    if (job.kind === 'reminder' && !config.standardWhatsApp) return { allowed: false, reason: 'provider_disabled' };
    if (!checkAttendance && channel === 'voice') return { allowed: true, deadline: job.expires_at };
    if (!enabled() || config.dryRun) return { allowed: false, reason: 'scheduler_paused', defer: true };
    if (job.expires_at <= clock()) return { allowed: false, reason: 'window_expired' };
    if (channel === 'voice' && checkAttendance && !job.confirmation_call && confirmed(job.revision).at !== null) {
      return { allowed: false, reason: 'attendance_confirmed' };
    }
    return { allowed: true, deadline: job.expires_at };
  }

  function confirm(patient, booking) {
    return db.transaction(() => {
      const rev = current(booking);
      if (!rev || rev.patient_id !== patient) throw new HttpError(404, 'Appointment not found.');
      if (!activeBooking(rev) || rev.starts_at <= clock()) throw new HttpError(409, 'This appointment cannot be confirmed.');
      db.run(`INSERT INTO reminder_attendance VALUES(?,'dashboard',?) ON CONFLICT DO NOTHING`, rev.revision, clock());
      return confirmed(rev.revision);
    });
  }

  function setZone(patient, timeZone) {
    db.run(`INSERT INTO reminder_patient_zones VALUES(?,?) ON CONFLICT(patient_id) DO UPDATE SET time_zone=excluded.time_zone`,
      patient, timeZone);
  }

  function pause(user, paused) {
    db.run('UPDATE reminder_control SET paused=?,updated_by=?,updated_at=? WHERE singleton=1', Number(paused), user, clock());
  }

  return { begin, bookingJobs, claim, finish, claimed, queue, current, confirmed, zone, activeBooking, delivery, enabled, liveDispatch, confirm, setZone, pause, control,
    voiceJob: id => db.get(projecting + ' WHERE j.voice_id=?', id),
    voiceJobByKey: key => db.get(projecting + ' WHERE j.event_key=?', key) };
}

module.exports = { reminderRepository, projecting };
