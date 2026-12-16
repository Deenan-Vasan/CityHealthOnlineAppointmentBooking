ALTER TABLE consultations ADD COLUMN reference TEXT NOT NULL DEFAULT '';
WITH numbered AS (
  SELECT id, row_number() OVER (ORDER BY starts_at,id) AS sequence,
    coalesce(strftime('%Y', starts_at / 1000, 'unixepoch'), '0000') AS year
  FROM consultations
)
UPDATE consultations SET reference=(
  SELECT printf('CON-%s-%06d', year, sequence) FROM numbered WHERE numbered.id=consultations.id
);
CREATE UNIQUE INDEX consultations_reference ON consultations(reference);
CREATE TRIGGER consultations_reference_required BEFORE INSERT ON consultations
WHEN NEW.reference=''
BEGIN
  SELECT raise(ABORT, 'Consultation reference is required');
END;
CREATE TRIGGER consultations_reference_immutable BEFORE UPDATE OF reference ON consultations
WHEN NEW.reference<>OLD.reference
BEGIN
  SELECT raise(ABORT, 'Consultation reference cannot change');
END;

ALTER TABLE whatsapp_events ADD COLUMN previous_slot_id TEXT REFERENCES availability(id);
UPDATE whatsapp_events SET previous_slot_id=(
  SELECT h.from_slot FROM appointment_history h
  WHERE whatsapp_events.event_key='appointment:'||h.id
    AND h.appointment_id=whatsapp_events.appointment_id AND h.to_slot=whatsapp_events.slot_id
    AND h.action='rescheduled'
) WHERE kind='rescheduled';

DROP TRIGGER whatsapp_appointment_event;
CREATE TRIGGER whatsapp_appointment_event AFTER INSERT ON appointment_history
WHEN NEW.action IN ('booked','cancelled','rescheduled')
BEGIN
  UPDATE whatsapp_events SET state='superseded',reason='appointment_changed',updated_at=NEW.occurred_at
    WHERE appointment_id=NEW.appointment_id AND state='queued'
      AND kind IN ('confirmation','reminder','join','rescheduled','followup')
      AND NEW.action IN ('cancelled','rescheduled');
  INSERT INTO whatsapp_events(event_key,kind,appointment_id,patient_id,slot_id,created_at,due_at,expires_at,updated_at,previous_slot_id)
    SELECT 'appointment:'||NEW.id,CASE NEW.action WHEN 'booked' THEN 'confirmation' ELSE NEW.action END,
      id,patient_id,slot_id,NEW.occurred_at,NEW.occurred_at,NEW.occurred_at+86400000,NEW.occurred_at,
      CASE WHEN NEW.action='rescheduled' THEN NEW.from_slot END
    FROM appointments WHERE id=NEW.appointment_id;
END;
