CREATE TABLE scribe_consents (
  id INTEGER PRIMARY KEY,
  consultation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  policy TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('accepted','declined','withdrawn')),
  recorded_at INTEGER NOT NULL,
  FOREIGN KEY(consultation_id,user_id) REFERENCES consultation_participants(consultation_id,user_id)
) STRICT;
CREATE INDEX scribe_consents_current ON scribe_consents(consultation_id,user_id,id DESC);

CREATE TABLE scribe_tasks (
  consultation_id TEXT PRIMARY KEY REFERENCES consultations(id),
  publisher_uid INTEGER NOT NULL CHECK(publisher_uid BETWEEN 1 AND 4294967295),
  provider_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('starting','running','recovering','stopping','stopped','failed')),
  stop_requested INTEGER,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_check INTEGER NOT NULL
) STRICT;
CREATE INDEX scribe_tasks_due ON scribe_tasks(next_check);

CREATE TABLE scribe_segments (
  id INTEGER PRIMARY KEY,
  consultation_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  segment_key TEXT NOT NULL,
  provider_segment TEXT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL CHECK(end_ms>=start_ms),
  language TEXT,
  final INTEGER NOT NULL DEFAULT 1 CHECK(final=1),
  sealed_text TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY(consultation_id,speaker_id) REFERENCES consultation_participants(consultation_id,user_id),
  UNIQUE(consultation_id,task_id,speaker_id,segment_key)
) STRICT;
CREATE INDEX scribe_segments_order ON scribe_segments(consultation_id,start_ms,id);
CREATE INDEX scribe_segments_expiry ON scribe_segments(expires_at);

CREATE TABLE clinical_revisions (
  consultation_id TEXT NOT NULL REFERENCES consultations(id),
  revision INTEGER NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('ai','doctor')),
  sealed_note TEXT NOT NULL,
  model TEXT,
  prompt_version TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(consultation_id,revision)
) STRICT;

CREATE TABLE clinical_approvals (
  consultation_id TEXT PRIMARY KEY REFERENCES consultations(id),
  revision INTEGER NOT NULL,
  approver_id TEXT NOT NULL REFERENCES users(id),
  approved_at INTEGER NOT NULL,
  FOREIGN KEY(consultation_id,revision) REFERENCES clinical_revisions(consultation_id,revision)
) STRICT;

CREATE TABLE approved_summaries (
  consultation_id TEXT PRIMARY KEY REFERENCES clinical_approvals(consultation_id),
  sealed_summary TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX approved_summaries_expiry ON approved_summaries(expires_at);

CREATE TABLE clinical_access_events (
  id INTEGER PRIMARY KEY,
  consultation_id TEXT NOT NULL REFERENCES consultations(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE TABLE clinical_outbox (
  consultation_id TEXT PRIMARY KEY REFERENCES clinical_approvals(consultation_id),
  event_type TEXT NOT NULL CHECK(event_type='consultation.summary_approved'),
  created_at INTEGER NOT NULL
) STRICT;
