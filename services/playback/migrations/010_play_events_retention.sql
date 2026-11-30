-- Retensi & agregasi play_events (issue #5). play_events = log mentah (start/progress tiap 15 dtk/complete/skip);
-- royalti & analitik TIDAK membacanya (dasar royalti = qualified_streams, analitik = agg_*). Job `play-events-retention`
-- meringkas baris lama ke agregat harian lalu menghapusnya dalam SATU statement (dihitung tepat sekali), hanya untuk
-- baris yang lebih tua dari min(akhir periode royalti tertutup terakhir, now() - retensi).
-- Hanya tabel baru kecil — tidak ada indeks baru di play_events (penghapusan menyusuri PK dari ujung terlama), aman di
-- dalam transaksi migrasi.

-- Agregat harian per tanggal WIB (dari received_at) × lagu/episode × jenis event. played_ms = Σ played_ms yang
-- dilaporkan: untuk complete/skip (sekali per sesi) ≈ total waktu dengar; untuk progress nilainya kumulatif per sesi
-- (bukan durasi) — gunakan `events` untuk progress.
CREATE TABLE IF NOT EXISTS play_events_daily (
  date       date NOT NULL,
  track_id   uuid,
  episode_id uuid,
  type       text NOT NULL,
  events     bigint NOT NULL DEFAULT 0,
  played_ms  bigint NOT NULL DEFAULT 0,
  CONSTRAINT play_events_daily_key UNIQUE NULLS NOT DISTINCT (date, track_id, episode_id, type)
);

-- Agregat bulanan (bulan kalender WIB = periode royalti) diturunkan dari harian — tanpa tabel/job kedua.
CREATE OR REPLACE VIEW play_events_monthly AS
  SELECT to_char(date, 'YYYY-MM') AS period, track_id, episode_id, type, sum(events)::bigint AS events, sum(played_ms)::bigint AS played_ms
    FROM play_events_daily GROUP BY 1, 2, 3, 4;

-- Batas periode royalti tertutup (read model dari event finance.royalty.period_published; satu baris).
-- event_at menjaga urutan: event lama yang diproses ulang (dead letter) tidak menimpa nilai yang lebih baru.
CREATE TABLE IF NOT EXISTS royalty_closed (
  id             smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  closed_through text NOT NULL CHECK (closed_through ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  event_at       timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
