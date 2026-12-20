-- #114: pendengar unik 28 hari tanpa count(DISTINCT) atas daily_listeners.
-- Satu baris per (artis, pendengar) dengan tanggal dengar TERAKHIR (WIB). Pendengar unik jendela 28 hari
-- = jumlah baris dengan last_date > hari-28 → count(*) index-only per artis (tanpa sort/dedup), hasil identik
-- dengan count(DISTINCT user_id) pada daily_listeners (user ada di jendela ⇔ tanggal terakhirnya di jendela).
-- Ditulis ingest (events.ts) pada tx yang sama dengan daily_listeners, hanya saat pasangan (artis, hari, user) baru.
CREATE TABLE IF NOT EXISTS artist_listener_last (
  artist_id uuid NOT NULL,
  user_id   uuid NOT NULL,
  last_date date NOT NULL,
  PRIMARY KEY (artist_id, user_id)
);
CREATE INDEX IF NOT EXISTS artist_listener_last_artist_date_idx ON artist_listener_last (artist_id, last_date);
-- Pembersihan baris kedaluwarsa (job uniques) menyusuri tanggal.
CREATE INDEX IF NOT EXISTS artist_listener_last_date_idx ON artist_listener_last (last_date);

-- Backfill terbatas: hanya pendengar yang masih relevan bagi jendela 28 hari (+ margin zona waktu); sisanya tidak
-- pernah terhitung. Idempoten (aman bila migrasi diulang).
INSERT INTO artist_listener_last (artist_id, user_id, last_date)
SELECT artist_id, user_id, max(date) FROM daily_listeners
WHERE date > current_date - 35
GROUP BY artist_id, user_id
ON CONFLICT (artist_id, user_id) DO UPDATE SET last_date = GREATEST(artist_listener_last.last_date, EXCLUDED.last_date);
