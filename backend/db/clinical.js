'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const day = 86400000;

function clinicalRepository(db, config, clock) {
  function seal(room, type, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.key, iv);
    cipher.setAAD(Buffer.from(room + ':' + type));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
  }

  function open(room, type, value) {
    if (!config.key || !value) return null;
    const bytes = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', config.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(room + ':' + type));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
  }

  function purge() {
    db.transaction(() => {
      const now = clock();
      db.run('DELETE FROM scribe_segments WHERE expires_at<=?', now);
      db.run('DELETE FROM clinical_outbox WHERE consultation_id IN (SELECT consultation_id FROM approved_summaries WHERE expires_at<=?)', now);
      db.run(`UPDATE clinical_revisions SET sealed_note='' WHERE (consultation_id,revision) IN
        (SELECT a.consultation_id,a.revision FROM clinical_approvals a JOIN approved_summaries s
          ON s.consultation_id=a.consultation_id WHERE s.expires_at<=?)`, now);
      db.run('DELETE FROM approved_summaries WHERE expires_at<=?', now);
      db.run(`UPDATE clinical_revisions AS r SET sealed_note='' WHERE expires_at<=? AND sealed_note<>'' AND NOT EXISTS
        (SELECT 1 FROM clinical_approvals a WHERE a.consultation_id=r.consultation_id AND a.revision=r.revision)`, now);
    });
  }

  function discardUnapproved(room) {
    db.run('DELETE FROM scribe_segments WHERE consultation_id=?', room);
    db.run(`UPDATE clinical_revisions SET sealed_note='' WHERE consultation_id=? AND
      NOT EXISTS (SELECT 1 FROM clinical_approvals WHERE consultation_id=?)`, room, room);
  }

  function segments(room) {
    return db.all(`SELECT s.id,speaker_id AS speakerId,p.role AS speakerRole,provider_segment AS providerSegment,
        start_ms AS startMs,end_ms AS endMs,language,final,sealed_text AS sealedText FROM scribe_segments s
      JOIN consultation_participants p ON p.consultation_id=s.consultation_id AND p.user_id=s.speaker_id
      WHERE s.consultation_id=? AND expires_at>? ORDER BY start_ms,id`, room, clock())
      .map(({ sealedText, ...item }) => ({ ...item, final: true, text: open(room, 'segment', sealedText) }));
  }

  function storeSegments(room, task, speaker, items) {
    const expiresAt = clock() + config.transcriptDays * day;
    let inserted = 0;
    for (const segment of items) {
      inserted += db.run(`INSERT INTO scribe_segments(consultation_id,speaker_id,task_id,segment_key,provider_segment,
        start_ms,end_ms,language,sealed_text,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      room, speaker, task, segment.key, segment.providerSegment, segment.startMs, segment.endMs, segment.language,
      seal(room, 'segment', segment.text), expiresAt).changes;
    }
    return inserted;
  }

  function audit(room, actor, action) {
    db.run('INSERT INTO clinical_access_events(consultation_id,actor_id,action,occurred_at) VALUES(?,?,?,?)',
      room, actor, action, clock());
  }

  function revision(room) {
    return db.get('SELECT coalesce(max(revision),0) AS number FROM clinical_revisions WHERE consultation_id=?', room).number;
  }

  function revisions(room, requested) {
    const rows = db.all(`SELECT revision,kind,model,prompt_version AS promptVersion,created_at AS createdAt
      FROM clinical_revisions WHERE consultation_id=? AND sealed_note<>'' AND (expires_at>? OR revision IN
        (SELECT revision FROM clinical_approvals WHERE consultation_id=?)) ORDER BY revision DESC`, room, clock(), room);
    const selected = rows.find(item => item.revision === requested) || rows[0];
    if (!selected) return { history: rows, selected: null };
    const row = db.get('SELECT sealed_note FROM clinical_revisions WHERE consultation_id=? AND revision=?', room, selected.revision);
    return { history: rows, selected: { ...selected, note: open(room, 'revision', row.sealed_note) } };
  }

  function save(room, number, actor, kind, note, model = null, version = null) {
    const now = clock();
    db.run(`INSERT INTO clinical_revisions VALUES(?,?,?,?,?,?,?,?,?)`, room, number, actor, kind,
      seal(room, 'revision', note), model, version, now, now + config.transcriptDays * day);
  }

  function approval(room) {
    return db.get(`SELECT revision,approver_id AS approverId,approved_at AS approvedAt
      FROM clinical_approvals WHERE consultation_id=?`, room);
  }

  function approve(room, number, actor, fields) {
    const now = clock();
    db.run('INSERT INTO clinical_approvals VALUES(?,?,?,?)', room, number, actor, now);
    db.run('INSERT INTO approved_summaries VALUES(?,?,?)', room, seal(room, 'summary', fields), now + config.summaryDays * day);
    db.run("INSERT INTO clinical_outbox VALUES(?, 'consultation.summary_approved', ?)", room, now);
    audit(room, actor, 'summary_approved');
  }

  function summary(room) {
    const item = db.get('SELECT sealed_summary FROM approved_summaries WHERE consultation_id=? AND expires_at>?', room, clock());
    return item ? open(room, 'summary', item.sealed_summary) : null;
  }

  return { audit, purge, discardUnapproved, segments, storeSegments, revision, revisions, save, approve, approval, summary };
}

module.exports = { clinicalRepository };
