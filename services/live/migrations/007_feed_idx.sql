-- Feed aktivitas (GET /v1/feed): siaran publik selesai, keyset by (ended_at, id).
CREATE INDEX IF NOT EXISTS streams_feed_ended_idx ON streams (ended_at DESC, id DESC) WHERE status = 'ENDED' AND access = 'PUBLIC' AND NOT is_demo;
