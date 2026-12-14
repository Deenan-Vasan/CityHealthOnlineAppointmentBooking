ALTER TABLE appointments ADD COLUMN follow_up_from TEXT REFERENCES appointments(id);
ALTER TABLE whatsapp_events ADD COLUMN verified_generation INTEGER;
CREATE UNIQUE INDEX appointments_active_followup ON appointments(follow_up_from) WHERE status='scheduled';

CREATE TABLE reminder_revisions (
  revision INTEGER PRIMARY KEY REFERENCES appointment_history(id),
  booking_id TEXT NOT NULL REFERENCES appointments(id),
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  doctor_id TEXT NOT NULL REFERENCES doctors(user_id),
  slot_id TEXT NOT NULL REFERENCES availability(id),
  starts_at INTEGER NOT NULL,
  booked_at INTEGER NOT NULL,
  follow_up INTEGER NOT NULL CHECK(follow_up IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  planned INTEGER NOT NULL DEFAULT 0 CHECK(planned IN (0,1))
) STRICT;
CREATE UNIQUE INDEX reminder_current_revision ON reminder_revisions(booking_id) WHERE active=1;
CREATE INDEX reminder_planning ON reminder_revisions(active,planned,revision);

CREATE TABLE reminder_jobs (
  id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL REFERENCES reminder_revisions(revision),
  kind TEXT NOT NULL CHECK(kind IN ('reminder','voice','join','followup')),
  channel TEXT NOT NULL CHECK(channel IN ('whatsapp','voice')),
  offset_minutes INTEGER NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','leased','queued','dry_run','expired','suppressed','failed','obsolete')),
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  whatsapp_id INTEGER UNIQUE REFERENCES whatsapp_events(id) ON DELETE SET NULL,
  voice_id TEXT UNIQUE REFERENCES outbound_voice_calls(id),
  delivery_state TEXT,
  delivered_update_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(revision,kind,channel,offset_minutes)
) STRICT;
CREATE INDEX reminder_due_jobs ON reminder_jobs(status,next_at);
CREATE INDEX reminder_job_revision ON reminder_jobs(revision,status);

CREATE TABLE reminder_attendance (
  revision INTEGER NOT NULL REFERENCES reminder_revisions(revision),
  source TEXT NOT NULL CHECK(source IN ('dashboard','whatsapp','voice')),
  confirmed_at INTEGER NOT NULL,
  PRIMARY KEY(revision,source)
) STRICT;

CREATE TABLE reminder_patient_zones (
  patient_id TEXT PRIMARY KEY REFERENCES patients(user_id),
  time_zone TEXT NOT NULL
) STRICT;

CREATE TABLE reminder_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  mode TEXT NOT NULL DEFAULT 'dry_run' CHECK(mode IN ('dry_run','live')),
  owner TEXT,
  owner_until INTEGER,
  heartbeat_at INTEGER,
  last_run_at INTEGER,
  updated_by TEXT REFERENCES users(id),
  updated_at INTEGER
) STRICT;
INSERT INTO reminder_control(singleton) VALUES(1);

INSERT INTO reminder_revisions(revision,booking_id,patient_id,doctor_id,slot_id,starts_at,booked_at,follow_up)
  SELECT h.id,a.id,a.patient_id,a.doctor_id,a.slot_id,a.starts_at,h.occurred_at,0
  FROM appointments a JOIN appointment_history h ON h.id=(
    SELECT max(id) FROM appointment_history WHERE appointment_id=a.id AND action IN ('booked','rescheduled'))
  WHERE a.status='scheduled';

CREATE TRIGGER reminders_project_lifecycle AFTER INSERT ON appointment_history
WHEN NEW.action IN ('booked','rescheduled','cancelled','completed','no_show')
BEGIN
  UPDATE whatsapp_events SET state='superseded',reason='reminder_obsolete',updated_at=NEW.occurred_at
    WHERE state='queued' AND id IN (SELECT j.whatsapp_id FROM reminder_jobs j
      JOIN reminder_revisions r ON r.revision=j.revision WHERE r.booking_id=NEW.appointment_id AND r.active=1);
  UPDATE reminder_jobs SET status='obsolete',reason='appointment_changed',lease_owner=NULL,lease_until=NULL,updated_at=NEW.occurred_at
    WHERE revision IN (SELECT revision FROM reminder_revisions WHERE booking_id=NEW.appointment_id AND active=1)
      AND status IN ('pending','leased','queued')
      AND (whatsapp_id IS NULL OR EXISTS(SELECT 1 FROM whatsapp_events e WHERE e.id=whatsapp_id AND e.state IN ('queued','superseded','skipped')))
      AND (voice_id IS NULL OR EXISTS(SELECT 1 FROM outbound_voice_calls c WHERE c.id=voice_id AND c.status IN ('queued','cancelled')));
  UPDATE reminder_revisions SET active=0 WHERE booking_id=NEW.appointment_id AND active=1;
  INSERT INTO reminder_revisions(revision,booking_id,patient_id,doctor_id,slot_id,starts_at,booked_at,follow_up)
    SELECT NEW.id,a.id,a.patient_id,a.doctor_id,a.slot_id,a.starts_at,NEW.occurred_at,a.follow_up_from IS NOT NULL
    FROM appointments a WHERE a.id=NEW.appointment_id AND a.status='scheduled' AND NEW.action IN ('booked','rescheduled');
END;

CREATE TRIGGER reminders_track_whatsapp_state AFTER UPDATE OF state ON whatsapp_events
WHEN OLD.state<>NEW.state
BEGIN
  UPDATE reminder_jobs SET delivery_state=NEW.state,delivered_update_at=NEW.updated_at WHERE whatsapp_id=NEW.id;
END;

CREATE TRIGGER reminders_track_voice_state AFTER UPDATE OF status ON outbound_voice_calls
WHEN OLD.status<>NEW.status
BEGIN
  UPDATE reminder_jobs SET delivery_state=NEW.status,delivered_update_at=NEW.updated_at WHERE voice_id=NEW.id;
END;

CREATE VIEW reminder_whatsapp_attendance AS
  SELECT r.revision, reply.occurred_at AS confirmed_at, reply.message_hash
  FROM whatsapp_replies reply JOIN whatsapp_events e ON e.id=reply.event_id
  JOIN reminder_revisions r ON r.booking_id=e.appointment_id AND r.active=1 AND r.slot_id=e.slot_id
  WHERE reply.action='confirm' AND e.patient_id=r.patient_id AND e.created_at>=r.booked_at
    AND NOT EXISTS (SELECT 1 FROM whatsapp_events newer WHERE newer.appointment_id=r.booking_id
      AND newer.kind IN ('rescheduled','cancelled') AND newer.id>e.id);

CREATE VIEW reminder_voice_attendance AS
  SELECT r.revision, response.confirmed_at, response.call_id
  FROM outbound_voice_attendance response JOIN outbound_voice_calls call ON call.id=response.call_id
  JOIN reminder_revisions r ON r.booking_id=call.booking_id AND r.active=1 AND r.slot_id=call.slot_id
  WHERE call.patient_id=r.patient_id AND call.created_at>=r.booked_at AND call.dry_run=0
    AND (call.stopped_at IS NULL OR call.stopped_at>=response.confirmed_at)
    AND NOT EXISTS (SELECT 1 FROM reminder_jobs j WHERE j.voice_id=call.id AND j.revision<>r.revision);

INSERT INTO reminder_attendance SELECT revision,'whatsapp',min(confirmed_at) FROM reminder_whatsapp_attendance GROUP BY revision;
INSERT INTO reminder_attendance SELECT revision,'voice',min(confirmed_at) FROM reminder_voice_attendance GROUP BY revision;

CREATE TRIGGER reminders_record_whatsapp_attendance AFTER INSERT ON whatsapp_replies
WHEN NEW.action='confirm'
BEGIN
  INSERT OR IGNORE INTO reminder_attendance
    SELECT revision,'whatsapp',confirmed_at FROM reminder_whatsapp_attendance WHERE message_hash=NEW.message_hash;
END;

CREATE TRIGGER reminders_record_voice_attendance AFTER INSERT ON outbound_voice_attendance
BEGIN
  INSERT OR IGNORE INTO reminder_attendance
    SELECT revision,'voice',confirmed_at FROM reminder_voice_attendance WHERE call_id=NEW.call_id;
END;
