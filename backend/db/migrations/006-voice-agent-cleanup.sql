CREATE TABLE voice_agent_sessions (
  user_id TEXT NOT NULL,
  flow TEXT NOT NULL CHECK (flow IN ('widget', 'booking')),
  channel TEXT NOT NULL UNIQUE,
  agent_id TEXT,
  reconcile_until INTEGER NOT NULL,
  PRIMARY KEY (user_id, flow)
) STRICT;
