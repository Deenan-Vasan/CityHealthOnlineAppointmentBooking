ALTER TABLE reminder_jobs ADD COLUMN confirmation_call INTEGER NOT NULL DEFAULT 0 CHECK(confirmation_call IN (0,1));
ALTER TABLE outbound_voice_calls ADD COLUMN confirmation_call INTEGER NOT NULL DEFAULT 0 CHECK(confirmation_call IN (0,1));
ALTER TABLE outbound_voice_calls ADD COLUMN demo_window_start INTEGER;

-- Move the old default reminder only when no provider attempt has started.
-- Keep completed or attempted work on its original schedule for audit.
CREATE TEMP TABLE revised_voice_jobs AS
  SELECT j.id,j.voice_id,r.starts_at-1800000 AS due_at,
    r.starts_at-coalesce((SELECT offset_minutes FROM reminder_jobs WHERE revision=r.revision AND kind='join'),15)*60000 AS expires_at
  FROM reminder_jobs j JOIN reminder_revisions r ON r.revision=j.revision
  WHERE r.active=1 AND j.kind='voice' AND j.offset_minutes=120
    AND (j.status IN ('pending','leased') OR (j.status='expired' AND j.reason='threshold_missed') OR
      (j.status='queued' AND EXISTS (SELECT 1 FROM outbound_voice_calls c WHERE c.id=j.voice_id AND c.status='queued')))
    AND r.starts_at-1800000>=r.booked_at
    AND NOT EXISTS (SELECT 1 FROM outbound_voice_attempts a WHERE a.call_id=j.voice_id);

UPDATE outbound_voice_calls AS c SET due_at=x.due_at,deadline_at=x.expires_at
  FROM revised_voice_jobs x WHERE c.id=x.voice_id;

UPDATE reminder_jobs AS j SET offset_minutes=30,due_at=x.due_at,next_at=x.due_at,expires_at=x.expires_at,
  status=CASE WHEN j.status='queued' THEN 'queued' ELSE 'pending' END,reason=NULL,lease_owner=NULL,lease_until=NULL
  FROM revised_voice_jobs x WHERE j.id=x.id;

DROP TABLE revised_voice_jobs;
