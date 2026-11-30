-- Kinerja: beranda katalog (`WHERE status='LIVE' ORDER BY release_date DESC, created_at DESC LIMIT n`)
-- sebelumnya mengurutkan SEMUA rilis LIVE di setiap permintaan; indeks parsial ini membaca n baris teratas saja.
CREATE INDEX IF NOT EXISTS releases_live_date_idx ON releases (release_date DESC, created_at DESC) WHERE status = 'LIVE';
