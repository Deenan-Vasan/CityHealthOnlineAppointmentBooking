ALTER TABLE whatsapp_contacts ADD COLUMN mobile_sealed TEXT;
ALTER TABLE whatsapp_contacts ADD COLUMN mobile_hash TEXT;
ALTER TABLE whatsapp_contacts ADD COLUMN mobile_verified_at INTEGER;
ALTER TABLE whatsapp_contacts ADD COLUMN mobile_synthetic INTEGER NOT NULL DEFAULT 0 CHECK(mobile_synthetic IN (0,1));
CREATE UNIQUE INDEX patient_mobile_identity ON whatsapp_contacts(mobile_hash) WHERE mobile_hash IS NOT NULL;

ALTER TABLE patients ADD COLUMN gender TEXT CHECK(gender IN ('woman','man','nonbinary','self_described','prefer_not_to_say'));
ALTER TABLE patients ADD COLUMN account_terms_version TEXT;
ALTER TABLE patients ADD COLUMN account_terms_at INTEGER;

ALTER TABLE whatsapp_consent_history ADD COLUMN destination_hash TEXT;
ALTER TABLE outbound_voice_audit ADD COLUMN consent_version TEXT;
ALTER TABLE outbound_voice_audit ADD COLUMN destination_hash TEXT;

CREATE TABLE mobile_verification_challenges (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK(purpose IN ('register','contact','recover')),
  destination_hash TEXT NOT NULL,
  patient_id TEXT,
  auth_version INTEGER,
  session_hash TEXT,
  code_hash TEXT,
  details_sealed TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX mobile_verification_destination ON mobile_verification_challenges(destination_hash,created_at);
CREATE INDEX mobile_verification_account ON mobile_verification_challenges(patient_id,created_at);
CREATE INDEX mobile_verification_expiry ON mobile_verification_challenges(expires_at);
