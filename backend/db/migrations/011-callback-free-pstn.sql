ALTER TABLE outbound_voice_attempts ADD COLUMN callback_free INTEGER NOT NULL DEFAULT 0 CHECK (callback_free IN (0, 1));
ALTER TABLE outbound_voice_attempts ADD COLUMN provider_accepted_at INTEGER;
ALTER TABLE outbound_voice_attempts ADD COLUMN pstn_verified_at INTEGER;
ALTER TABLE outbound_voice_attempts ADD COLUMN pstn_expired_unverified_at INTEGER;
