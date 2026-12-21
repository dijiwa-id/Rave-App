-- Feed aktivitas (GET /v1/feed): episode tayang terbaru lintas acara, keyset by (published_at, id).
CREATE INDEX IF NOT EXISTS episodes_feed_idx ON episodes (published_at DESC, id DESC) WHERE status = 'PUBLISHED';
