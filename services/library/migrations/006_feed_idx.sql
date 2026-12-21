-- Feed aktivitas (GET /v1/feed): playlist publik buatan pengguna terbaru, keyset by (created_at, id).
CREATE INDEX IF NOT EXISTS playlists_feed_idx ON playlists (created_at DESC, id DESC) WHERE visibility = 'PUBLIC' AND NOT is_editorial;
