ALTER TABLE appointments ADD COLUMN voice_proposal_id TEXT;
CREATE UNIQUE INDEX appointments_voice_proposal ON appointments(voice_proposal_id)
  WHERE voice_proposal_id IS NOT NULL;
