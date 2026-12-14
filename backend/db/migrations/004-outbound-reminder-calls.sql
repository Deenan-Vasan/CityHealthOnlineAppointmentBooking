CREATE TABLE outbound_voice_preferences (
  patient_id TEXT PRIMARY KEY REFERENCES patients(user_id),
  destination_hash TEXT,
  destination_verified_at INTEGER,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  consent_version TEXT NOT NULL,
  language TEXT NOT NULL,
  changed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE outbound_voice_audit (
  id INTEGER PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  actor_id TEXT REFERENCES users(id),
  call_id TEXT,
  action TEXT NOT NULL,
  happened_at INTEGER NOT NULL
) STRICT;
CREATE TABLE outbound_voice_calls (
  id TEXT PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  booking_id TEXT NOT NULL REFERENCES appointments(id),
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  slot_id TEXT NOT NULL REFERENCES availability(id),
  kind TEXT NOT NULL CHECK(kind IN ('test','reminder')),
  actor_id TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK(status IN ('queued','starting','initiated','ringing','answered','agent_active','stopping','completed','no_answer','busy','failed','cancelled','unknown','dry_run')),
  outcome TEXT CHECK(outcome IS NULL OR outcome IN ('confirmed','requested_reschedule','requested_cancellation','no_answer','busy','rejected','voicemail','wrong_recipient','opted_out','provider_failure','unknown')),
  due_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  destination_hash TEXT NOT NULL,
  destination_verified_at INTEGER NOT NULL,
  destination_masked TEXT NOT NULL,
  language TEXT NOT NULL,
  dry_run INTEGER NOT NULL CHECK(dry_run IN (0,1)),
  stopped_at INTEGER,
  verified_at INTEGER
) STRICT;
CREATE INDEX outbound_voice_queue ON outbound_voice_calls(status,due_at);
CREATE INDEX outbound_voice_patient ON outbound_voice_calls(patient_id,created_at);
CREATE UNIQUE INDEX outbound_voice_active_booking ON outbound_voice_calls(booking_id)
  WHERE status IN ('starting','initiated','ringing','answered','agent_active','stopping');
CREATE TABLE outbound_voice_attempts (
  id INTEGER PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES outbound_voice_calls(id),
  number INTEGER NOT NULL,
  channel TEXT NOT NULL UNIQUE,
  pstn_uid INTEGER NOT NULL,
  agent_uid INTEGER NOT NULL,
  provider_id TEXT UNIQUE,
  agent_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  dialed_at INTEGER,
  next_poll_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  closed_at INTEGER,
  pstn_ended INTEGER NOT NULL DEFAULT 0,
  agent_stopped INTEGER NOT NULL DEFAULT 0,
  UNIQUE(call_id,number),
  CHECK(pstn_uid <> agent_uid)
) STRICT;
CREATE INDEX outbound_voice_recovery ON outbound_voice_attempts(closed_at,next_poll_at);
CREATE INDEX outbound_voice_gateway_rate ON outbound_voice_attempts(dialed_at);
CREATE TABLE outbound_voice_states (
  id INTEGER PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES outbound_voice_calls(id),
  attempt_id INTEGER REFERENCES outbound_voice_attempts(id),
  state TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  event_key TEXT UNIQUE
) STRICT;
CREATE TABLE outbound_voice_tools (
  attempt_id INTEGER NOT NULL REFERENCES outbound_voice_attempts(id),
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  PRIMARY KEY(attempt_id,request_id)
) STRICT;
CREATE TABLE outbound_voice_attendance (
  call_id TEXT PRIMARY KEY REFERENCES outbound_voice_calls(id),
  confirmed_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER outbound_voice_appointment_change AFTER INSERT ON appointment_history
WHEN NEW.action IN ('cancelled','rescheduled','completed','no_show')
BEGIN
  INSERT INTO outbound_voice_states(call_id,state,occurred_at)
    SELECT id,'cancelled',NEW.occurred_at FROM outbound_voice_calls WHERE booking_id=NEW.appointment_id AND status='queued';
  UPDATE outbound_voice_calls SET status='cancelled',stopped_at=NEW.occurred_at,updated_at=NEW.occurred_at
    WHERE booking_id=NEW.appointment_id AND status='queued';
  UPDATE outbound_voice_calls SET stopped_at=coalesce(stopped_at,NEW.occurred_at)
    WHERE booking_id=NEW.appointment_id AND status IN ('starting','initiated','ringing','answered','agent_active','stopping');
END;
