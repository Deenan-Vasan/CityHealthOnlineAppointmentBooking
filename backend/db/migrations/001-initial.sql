CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('patient','doctor','administrator')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  auth_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE patients (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  mrn TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE specialties (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
) STRICT;

CREATE TABLE doctors (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  specialty_id TEXT NOT NULL REFERENCES specialties(id)
) STRICT;

CREATE INDEX doctors_specialty ON doctors(specialty_id);

CREATE TABLE availability (
  id TEXT PRIMARY KEY,
  doctor_id TEXT NOT NULL REFERENCES doctors(user_id),
  starts_at INTEGER NOT NULL CHECK(starts_at > 0 AND starts_at % 1800000 = 0),
  ends_at INTEGER NOT NULL CHECK(ends_at = starts_at + 1800000),
  UNIQUE(doctor_id, starts_at),
  UNIQUE(id, doctor_id, starts_at)
) STRICT;

CREATE TABLE appointments (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES patients(user_id),
  doctor_id TEXT NOT NULL REFERENCES doctors(user_id),
  slot_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled','completed','no_show')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(slot_id, doctor_id, starts_at) REFERENCES availability(id, doctor_id, starts_at)
) STRICT;

CREATE UNIQUE INDEX appointments_slot_active ON appointments(slot_id) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX appointments_patient_time ON appointments(patient_id, starts_at) WHERE status <> 'cancelled';
CREATE INDEX appointments_patient_history ON appointments(patient_id, starts_at);
CREATE INDEX appointments_doctor_history ON appointments(doctor_id, starts_at);

CREATE TABLE consultations (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments(id),
  channel TEXT NOT NULL UNIQUE,
  patient_uid INTEGER NOT NULL CHECK(patient_uid BETWEEN 1 AND 4294967295),
  doctor_uid INTEGER NOT NULL CHECK(doctor_uid BETWEEN 1 AND 4294967295),
  agent_uid INTEGER NOT NULL CHECK(agent_uid BETWEEN 1 AND 4294967295),
  avatar_uid INTEGER NOT NULL CHECK(avatar_uid BETWEEN 1 AND 4294967295),
  opens_at INTEGER NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('scheduled','ready','in_progress','completed','cancelled','no_show')),
  CHECK(opens_at < starts_at AND starts_at < ends_at),
  CHECK(patient_uid <> doctor_uid AND patient_uid <> agent_uid AND patient_uid <> avatar_uid
    AND doctor_uid <> agent_uid AND doctor_uid <> avatar_uid AND agent_uid <> avatar_uid)
) STRICT;

CREATE UNIQUE INDEX consultations_current ON consultations(appointment_id) WHERE status <> 'cancelled';

CREATE TABLE consultation_participants (
  consultation_id TEXT NOT NULL REFERENCES consultations(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('patient','doctor')),
  uid INTEGER NOT NULL CHECK(uid BETWEEN 1 AND 4294967295),
  grant_hash TEXT,
  session_hash TEXT,
  grant_until INTEGER,
  joined_at INTEGER,
  PRIMARY KEY(consultation_id, user_id),
  UNIQUE(consultation_id, role),
  UNIQUE(consultation_id, uid)
) STRICT;

CREATE TABLE appointment_history (
  id INTEGER PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments(id),
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL CHECK(action IN ('booked','cancelled','rescheduled','completed','no_show')),
  from_slot TEXT REFERENCES availability(id),
  to_slot TEXT REFERENCES availability(id),
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE INDEX appointment_history_appointment ON appointment_history(appointment_id, id);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  actor_id TEXT REFERENCES users(id),
  event TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE INDEX audit_events_subject ON audit_events(subject_id, id);
