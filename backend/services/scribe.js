'use strict';

const { randomInt } = require('node:crypto');
const { HttpError } = require('../middleware/security');
const { clinicalRepository } = require('../db/clinical');
const { checkedNote } = require('./clinical-note');
const { readFinalSegments } = require('./stt');

const roomFields = `SELECT c.*, a.patient_id, a.doctor_id FROM consultations c JOIN appointments a ON a.id=c.appointment_id`;
const second = 1000;
const running = new Set(['RUNNING', 'RECOVERING', 'STARTING', 'IDLE', 'STOPPING', 'FAILED']);
const terminal = new Set(['stopped', 'failed']);

function createScribe({ db, appointments, consultations, config, stt, draft, clock, logger }) {
  const repo = clinicalRepository(db, config, clock);
  const work = new Map();
  const drafting = new Map();
  const taskFor = id => db.get('SELECT * FROM scribe_tasks WHERE consultation_id=?', id);
  const roomFor = id => db.get(roomFields + ' WHERE c.id=?', id);
  const lastConsent = (id, user) => db.get(`SELECT decision,policy FROM scribe_consents
    WHERE consultation_id=? AND user_id=? ORDER BY id DESC LIMIT 1`, id, user);

  function authorized(user, bookingId, role) {
    const appointment = appointments.owned(user, bookingId);
    if (role && user.role !== role) throw new HttpError(403, 'This account cannot perform that action.');
    const room = db.get(roomFields + " WHERE c.appointment_id=? AND c.status<>'cancelled'", appointment.id);
    if (!room) throw new HttpError(404, 'Consultation not found.');
    return { room, appointment };
  }

  function hasConsent(room) {
    return [room.patient_id, room.doctor_id].every(id => {
      const record = lastConsent(room.id, id);
      return record?.policy === config.policy && record.decision === 'accepted';
    });
  }

  function participantsPresent(room) {
    return db.get(`SELECT count(*) AS total FROM consultation_participants p JOIN users u ON u.id=p.user_id
      WHERE consultation_id=? AND joined_at IS NOT NULL AND grant_until>? AND u.active=1`, room.id, clock()).total === 2;
  }

  function mayRun(room) {
    return config.enabled && room.status === 'in_progress' && room.ends_at - clock() > second &&
      hasConsent(room) && participantsPresent(room);
  }

  function stopRecord(id) {
    const result = db.run(`UPDATE scribe_tasks SET stop_requested=?,next_check=0
      WHERE consultation_id=? AND stop_requested IS NULL AND status IN ('starting','running','recovering','stopping')`, clock(), id);
    const job = work.get(id);
    if (result.changes && job) {
      job.urgent = true;
      job.interrupt.abort();
    }
  }

  function allocate(room) {
    const used = [room.patient_uid, room.doctor_uid, room.agent_uid, room.avatar_uid, taskFor(room.id)?.publisher_uid];
    let uid;
    do { uid = randomInt(1, 0x80000000); } while (used.includes(uid));
    return uid;
  }

  function prepare(room, retry = false) {
    if (!mayRun(room)) return false;
    if (taskFor(room.id) && !retry) return false;
    const now = clock();
    return db.run(`INSERT INTO scribe_tasks(consultation_id,publisher_uid,status,started_at,updated_at,next_check)
      VALUES(?,?,'starting',?,?,0) ON CONFLICT(consultation_id) DO UPDATE SET publisher_uid=excluded.publisher_uid,
      provider_id=NULL,status='starting',stop_requested=NULL,started_at=excluded.started_at,updated_at=excluded.updated_at,next_check=0
      WHERE scribe_tasks.status='failed' AND scribe_tasks.stop_requested IS NULL`,
    room.id, allocate(room), now, now).changes > 0;
  }

  function status(user, bookingId) {
    const { room } = authorized(user, bookingId);
    const task = taskFor(room.id);
    const mine = lastConsent(room.id, user.id);
    const both = hasConsent(room);
    const active = task?.status === 'running' && !task.stop_requested && mayRun(room);
    return { enabled: config.enabled, policy: config.policy, transcriptDays: config.transcriptDays, summaryDays: config.summaryDays,
      decision: mine?.policy === config.policy || mine?.decision === 'withdrawn' ? mine.decision : 'pending',
      both, status: task?.stop_requested && !terminal.has(task.status) ? 'stopping' : task?.status || 'idle',
      publisherUid: active ? task.publisher_uid : null,
      retry: user.role === 'doctor' && task?.status === 'failed' && !task.stop_requested && mayRun(room),
    };
  }

  function consent(session, bookingId, grant, policy, decision) {
    const { room } = authorized(session.user, bookingId);
    let start = false;
    db.transaction(() => {
      if (!config.enabled) throw new HttpError(503, 'Clinical scribing is unavailable.');
      if (policy !== config.policy) throw new HttpError(409, 'The consent policy changed. Reopen the consent notice.');
      const fresh = roomFor(room.id);
      if (decision !== 'withdrawn') consultations.requireJoinedGrant(session, fresh.id, grant);
      const existing = lastConsent(room.id, session.user.id);
      if (existing?.decision === 'withdrawn' && decision !== 'withdrawn') {
        throw new HttpError(409, 'Consent was withdrawn for this consultation.');
      }
      if (decision === 'declined' && existing?.decision === 'accepted') {
        throw new HttpError(409, 'Use Withdraw consent to revoke an earlier acceptance.');
      }
      if (existing?.decision === decision && existing.policy === policy) return;
      db.run(`INSERT INTO scribe_consents(consultation_id,user_id,policy,decision,recorded_at) VALUES(?,?,?,?,?)`,
        room.id, session.user.id, policy, decision, clock());
      repo.audit(room.id, session.user.id, 'consent_' + decision);
      if (decision === 'withdrawn') {
        stopRecord(room.id);
        repo.discardUnapproved(room.id);
      } else if (decision === 'accepted') {
        start = prepare(fresh);
      }
    });
    if (decision === 'withdrawn') drafting.get(room.id)?.abort();
    if (start || decision === 'withdrawn') kick(room.id, start);
    return status(session.user, bookingId);
  }

  function setTask(id, state, provider, delay) {
    const now = clock();
    db.run('UPDATE scribe_tasks SET status=?,provider_id=?,updated_at=?,next_check=? WHERE consultation_id=?',
      state, provider, now, now + delay, id);
  }

  async function stopProvider(id) {
    try {
      const result = await stt.stop(id);
      return result.status === 'STOPPED';
    } catch (error) {
      if (error.code === 404) return true;
      throw error;
    }
  }

  async function reconcile(id, start, interrupt) {
    const room = roomFor(id);
    let task = taskFor(id);
    if (!room || !task || terminal.has(task.status)) return;
    if (!mayRun(room) && !task.stop_requested) {
      stopRecord(id);
      task = taskFor(id);
    }
    if (start && !task.stop_requested && !task.provider_id) {
      try {
        const response = await stt.start(room, task);
        if (typeof response.agent_id !== 'string' || !response.agent_id) throw new Error('Missing provider ID');
        setTask(id, response.status === 'RUNNING' ? 'running' : 'recovering', response.agent_id, 10 * second);
      } catch {
        setTask(id, 'recovering', null, 3 * second);
      }
      task = taskFor(id);
      if (!task.stop_requested && mayRun(roomFor(id))) return;
      stopRecord(id);
      task = taskFor(id);
    }
    if (!task.provider_id) {
      const found = await stt.find(room.channel, task.started_at, interrupt);
      if (found.length === 1 && !task.stop_requested && mayRun(roomFor(id))) {
        setTask(id, found[0].status === 'RUNNING' ? 'running' : 'recovering', found[0].agent_id, 5 * second);
      } else if (found.length) {
        stopRecord(id);
        await Promise.all(found.map(agent => stopProvider(agent.agent_id)));
        setTask(id, 'stopping', null, 3 * second);
      } else if (clock() - task.started_at > config.timeout + 45 * second) {
        setTask(id, task.stop_requested ? 'stopped' : 'failed', null, 0);
      } else {
        setTask(id, task.stop_requested ? 'stopping' : 'recovering', null, 5 * second);
      }
      return;
    }
    const provider = task.provider_id;
    if (task.stop_requested) {
      const done = await stopProvider(provider);
      if (done) {
        setTask(id, 'stopped', provider, 0);
        return;
      }
    }
    let response;
    try { response = await stt.query(provider, interrupt); } catch (error) {
      if (error.code !== 404) throw error;
      response = { status: 'STOPPED' };
    }
    if (!running.has(response.status) && response.status !== 'STOPPED') throw new Error('Unknown STT task status');
    if (response.status === 'STOPPED' || (response.status === 'FAILED' && await stopProvider(provider))) {
      setTask(id, task.stop_requested ? 'stopped' : 'failed', provider, 0);
    }
    else setTask(id, task.stop_requested ? 'stopping' : response.status === 'RUNNING' ? 'running' : 'recovering',
      provider, (task.stop_requested ? 3 : 10) * second);
  }

  function kick(id, start = false) {
    if (!stt || work.has(id)) return work.get(id)?.promise;
    const job = { interrupt: new AbortController(), urgent: false };
    job.promise = reconcile(id, start, job.interrupt.signal).catch(() => {
      const task = taskFor(id);
      if (task && !terminal.has(task.status)) {
        setTask(id, task.stop_requested ? 'stopping' : 'recovering', task.provider_id, 10 * second);
      }
      if (!job.urgent) logger.warn('CityHealth transcription operation will be retried.');
    }).finally(() => {
      work.delete(id);
      const task = taskFor(id);
      if (job.urgent && task?.stop_requested && !terminal.has(task.status)) kick(id);
    });
    work.set(id, job);
    return job.promise;
  }

  function changed(bookingId) {
    if (!stt) return;
    const rooms = db.all(roomFields + ' WHERE c.appointment_id=?', bookingId);
    for (const room of rooms) {
      const task = taskFor(room.id);
      if (!task) {
        if (db.transaction(() => prepare(room))) kick(room.id, true);
      } else if (!terminal.has(task.status) && !mayRun(room)) {
        stopRecord(room.id);
        kick(room.id);
      }
    }
  }

  function stop(user, bookingId) {
    const { room } = authorized(user, bookingId, 'doctor');
    stopRecord(room.id);
    kick(room.id);
  }

  function retry(user, bookingId) {
    const { room } = authorized(user, bookingId, 'doctor');
    if (!db.transaction(() => taskFor(room.id)?.status === 'failed' && prepare(room, true))) {
      throw new HttpError(409, 'Transcription cannot be retried at this time.');
    }
    kick(room.id, true);
  }

  function tick({ restart = false } = {}) {
    repo.purge();
    if (!stt) return [];
    const active = db.all(`SELECT consultation_id,next_check FROM scribe_tasks WHERE status NOT IN ('stopped','failed')`);
    const pending = [];
    for (const item of active) {
      const id = item.consultation_id;
      const stopped = restart || !mayRun(roomFor(id));
      if (stopped && !taskFor(id).stop_requested) stopRecord(id);
      if (restart || item.next_check <= clock() || (stopped && taskFor(id).next_check === 0)) pending.push(kick(id));
    }
    return Promise.all(pending);
  }

  function ingest(session, bookingId, grant, publisherUid, payloads) {
    const { room } = authorized(session.user, bookingId, 'doctor');
    return db.transaction(() => {
      consultations.requireJoinedGrant(session, room.id, grant);
      const task = taskFor(room.id);
      if (!mayRun(roomFor(room.id)) || task?.status !== 'running' || task.stop_requested || task.publisher_uid !== publisherUid) {
        throw new HttpError(409, 'Transcription is inactive.');
      }
      let inserted = 0;
      for (const payload of payloads) {
        let packet;
        try { packet = readFinalSegments(payload); } catch { throw new HttpError(400, 'Invalid transcription packet.'); }
        const speaker = db.get('SELECT user_id FROM consultation_participants WHERE consultation_id=? AND uid=?', room.id, packet.uid);
        if (!speaker) throw new HttpError(400, 'Unrecognized speaker.');
        inserted += repo.storeSegments(room.id, task.provider_id, speaker.user_id, packet.segments);
      }
      return { inserted };
    });
  }

  function documentationStatus(user, bookingId) {
    if (!config.key) return 'disabled';
    const { room } = authorized(user, bookingId);
    if (room.status !== 'completed') return 'unavailable';
    if (db.get('SELECT 1 FROM approved_summaries WHERE consultation_id=? AND expires_at>?', room.id, clock())) return 'approved';
    if (repo.approval(room.id)) return 'expired';
    const revision = db.get("SELECT 1 FROM clinical_revisions WHERE consultation_id=? AND sealed_note<>'' AND expires_at>?", room.id, clock());
    const pending = revision || db.get('SELECT 1 FROM scribe_segments WHERE consultation_id=? AND expires_at>?', room.id, clock());
    return user.role === 'doctor' && revision ? 'draft' : pending ? 'pending' : 'unavailable';
  }

  function completed(user, bookingId, role) {
    const result = authorized(user, bookingId, role);
    if (!config.key || result.room.status !== 'completed') throw new HttpError(404, 'Clinical documentation unavailable.');
    return result;
  }

  function documentation(user, bookingId, wanted) {
    const { room, appointment } = completed(user, bookingId, 'doctor');
    return db.transaction(() => {
      const approval = repo.approval(room.id) || null;
      const notes = approval && !repo.summary(room.id) ? { history: [], selected: null } : repo.revisions(room.id, wanted);
      repo.audit(room.id, user.id, 'documentation_viewed');
      return { ...notes, approval, appointment, transcript: repo.segments(room.id), version: repo.revision(room.id) };
    });
  }

  function editable(room, version) {
    if (repo.approval(room.id) || repo.revision(room.id) !== version) {
      throw new HttpError(409, 'The note changed. Reload the latest revision.');
    }
  }

  function save(user, bookingId, version, fields, flags) {
    const { room } = completed(user, bookingId, 'doctor');
    return db.transaction(() => {
      editable(room, version);
      repo.save(room.id, version + 1, user.id, 'doctor', { fields: checkedNote(fields), flags });
      repo.audit(room.id, user.id, 'revision_saved');
      return { version: version + 1 };
    });
  }

  async function generate(user, bookingId, version) {
    const { room } = completed(user, bookingId, 'doctor');
    if (!config.enabled || !hasConsent(room) || !draft) throw new HttpError(409, 'AI generation requires current consent from both participants.');
    editable(room, version);
    if (drafting.has(room.id)) throw new HttpError(409, 'AI generation is already in progress.');
    const segments = repo.segments(room.id);
    if (!segments.length) throw new HttpError(409, 'No eligible finalized transcript is available.');
    const cancellation = new AbortController();
    drafting.set(room.id, cancellation);
    try {
      const note = await draft(segments, cancellation.signal);
      return db.transaction(() => {
        editable(room, version);
        if (!hasConsent(room) || repo.segments(room.id).length !== segments.length) {
          throw new HttpError(409, 'Consent or transcript changed during generation.');
        }
        repo.save(room.id, version + 1, user.id, 'ai', { fields: checkedNote(note.fields), flags: note.flags, limited: true },
          note.model, note.promptVersion);
        repo.audit(room.id, user.id, 'draft_generated');
        return { version: version + 1 };
      });
    } finally { drafting.delete(room.id); }
  }

  function approve(user, bookingId, version) {
    const { room } = completed(user, bookingId, 'doctor');
    return db.transaction(() => {
      editable(room, version);
      const latest = repo.revisions(room.id).selected;
      if (latest?.kind !== 'doctor' || latest.note.flags.length) {
        throw new HttpError(409, 'Save a reviewed revision and resolve flagged content before approval.');
      }
      repo.approve(room.id, version, user.id, latest.note.fields);
    });
  }

  function summary(user, bookingId) {
    const { room, appointment } = completed(user, bookingId, 'patient');
    return db.transaction(() => {
      const fields = repo.summary(room.id);
      if (!fields) throw new HttpError(404, 'An approved summary is unavailable.');
      repo.audit(room.id, user.id, 'summary_viewed');
      return { fields, doctor: appointment.doctorName, startsAt: appointment.startsAt,
        approvedAt: repo.approval(room.id).approvedAt };
    });
  }

  return { status, consent, changed, tick, stop, retry, ingest, documentationStatus, documentation, generate, save, approve, summary };
}

module.exports = { createScribe };
