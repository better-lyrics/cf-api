-- Requests per partner per UTC day, for the daily limit on partner API keys.
CREATE TABLE IF NOT EXISTS partner_usage (
  partner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (partner_id, day)
) WITHOUT ROWID;

-- Videos whose lyrics changed, waiting to be sent to partner invalidation callbacks.
-- WITHOUT ROWID and no index on queued_at, so queueing or clearing a video is one row write. The queue
-- is drained every 10 minutes, so the sender scanning it in full only costs a few reads.
CREATE TABLE IF NOT EXISTS partner_invalidations (
  video_id TEXT PRIMARY KEY,
  queued_at INTEGER NOT NULL
) WITHOUT ROWID;
