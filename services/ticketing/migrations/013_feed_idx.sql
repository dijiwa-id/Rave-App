-- Feed aktivitas (GET /v1/feed): event terbit terbaru, keyset by (published_at, id).
CREATE INDEX IF NOT EXISTS events_feed_idx ON events (published_at DESC, id DESC) WHERE status = 'PUBLISHED';
