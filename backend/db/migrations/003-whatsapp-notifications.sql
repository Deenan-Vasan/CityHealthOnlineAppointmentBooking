CREATE TABLE whatsapp_contacts (
  patient_id TEXT PRIMARY KEY REFERENCES patients(user_id),
  phone_sealed TEXT,
  phone_hash TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','verified','withdrawn')),
  policy TEXT NOT NULL,
  consent_at INTEGER NOT NULL,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL,
  challenge_hash TEXT UNIQUE,
  challenge_until INTEGER
) STRICT;
CREATE UNIQUE INDEX whatsapp_verified_destination ON whatsapp_contacts(phone_hash) WHERE state='verified';
CREATE TABLE whatsapp_consent_history (
  id INTEGER PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  action TEXT NOT NULL CHECK(action IN ('opted_in','destination_changed','verified','withdrawn','expired')),
  policy TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE TABLE whatsapp_events (
  id INTEGER PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('confirmation','reminder','join','rescheduled','cancelled','summary','followup')),
  appointment_id TEXT NOT NULL REFERENCES appointments(id),
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  slot_id TEXT NOT NULL REFERENCES availability(id),
  consultation_id TEXT,
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','accepted','sent','delivered','read','failed','unknown','skipped','superseded','dry_run')),
  reason TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT UNIQUE,
  meta_id TEXT UNIQUE,
  destination_hash TEXT,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX whatsapp_queue ON whatsapp_events(state,due_at);
CREATE INDEX whatsapp_patient_history ON whatsapp_events(patient_id,id);
CREATE INDEX whatsapp_event_booking ON whatsapp_events(appointment_id,state);
CREATE TABLE whatsapp_attempts (
  event_id INTEGER NOT NULL REFERENCES whatsapp_events(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  result TEXT,
  PRIMARY KEY(event_id,number)
) STRICT;
CREATE TABLE whatsapp_delivery_history (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES whatsapp_events(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  provider_time INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  UNIQUE(event_id,state,provider_time)
) STRICT;
CREATE TABLE whatsapp_webhooks (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
) STRICT;
CREATE TABLE whatsapp_receipts (
  meta_id TEXT NOT NULL,
  state TEXT NOT NULL,
  destination_hash TEXT NOT NULL,
  provider_time INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(meta_id,state,provider_time)
) STRICT;
CREATE TABLE whatsapp_reply_tokens (
  token_hash TEXT PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES whatsapp_events(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK(action IN ('confirm','reschedule','cancel')),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE whatsapp_replies (
  message_hash TEXT PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES whatsapp_events(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  UNIQUE(event_id,action)
) STRICT;

CREATE TRIGGER whatsapp_appointment_event AFTER INSERT ON appointment_history
WHEN NEW.action IN ('booked','cancelled','rescheduled')
BEGIN
  UPDATE whatsapp_events SET state='superseded',reason='appointment_changed',updated_at=NEW.occurred_at
    WHERE appointment_id=NEW.appointment_id AND state='queued'
      AND kind IN ('confirmation','reminder','join','rescheduled','followup')
      AND NEW.action IN ('cancelled','rescheduled');
  INSERT INTO whatsapp_events(event_key,kind,appointment_id,patient_id,slot_id,created_at,due_at,expires_at,updated_at)
    SELECT 'appointment:'||NEW.id,CASE NEW.action WHEN 'booked' THEN 'confirmation' ELSE NEW.action END,
      id,patient_id,slot_id,NEW.occurred_at,NEW.occurred_at,NEW.occurred_at+86400000,NEW.occurred_at
    FROM appointments WHERE id=NEW.appointment_id;
END;

CREATE TRIGGER whatsapp_summary_event AFTER INSERT ON clinical_outbox
WHEN NEW.event_type='consultation.summary_approved'
BEGIN
  INSERT INTO whatsapp_events(event_key,kind,appointment_id,patient_id,slot_id,consultation_id,
    created_at,due_at,expires_at,updated_at)
    SELECT 'summary:'||NEW.consultation_id,'summary',a.id,a.patient_id,a.slot_id,NEW.consultation_id,
      NEW.created_at,NEW.created_at,NEW.created_at+86400000,NEW.created_at
    FROM appointments a JOIN consultations c ON c.appointment_id=a.id WHERE c.id=NEW.consultation_id;
END;
