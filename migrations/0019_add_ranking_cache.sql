-- Shared (non-personal) crowd rankings by video id. `payload` is a RankingPayload without `userVote`,
-- and is NULL while a row is an invalidation tombstone. `version` is Unison's per-video counter, so a
-- push or write-back that arrives out of order can't roll the cache back. Timestamps are in milliseconds.
CREATE TABLE IF NOT EXISTS ranking_cache (
    video_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 0,
    payload TEXT,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    invalidated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ranking_cache_fetched_at ON ranking_cache(fetched_at);

-- The same per-video counter for the shared Unison copy, so refresh pushes can be ordered.
ALTER TABLE unison_cache ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
