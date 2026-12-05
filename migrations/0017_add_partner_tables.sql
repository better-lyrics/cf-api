-- Requests per partner per UTC day, for the daily limit on partner API keys.
CREATE TABLE IF NOT EXISTS partner_usage (
  partner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (partner_id, day)
) WITHOUT ROWID;

-- Videos whose lyrics changed, waiting to be sent to partner invalidation callbacks.
CREATE TABLE IF NOT EXISTS partner_invalidations (
  video_id TEXT PRIMARY KEY,
  queued_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_partner_invalidations_queued_at ON partner_invalidations (queued_at);
