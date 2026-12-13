-- #36 tahap B: ruang tunggu (waiting room) penjualan tiket — ADR-0005.
-- Mode per event: 'auto' (ikut ambang kuota + saklar global), 'on', 'off'. Hanya Super Admin/OPS yang mengubahnya.
ALTER TABLE events ADD COLUMN IF NOT EXISTS waiting_room text NOT NULL DEFAULT 'auto';
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_waiting_room_check;
ALTER TABLE events ADD CONSTRAINT events_waiting_room_check CHECK (waiting_room IN ('auto','on','off'));

-- Satu baris per (event, akun). rank kecil = lebih dulu: sebelum penjualan dibuka rank acak di [-1,0) (urutan diacak),
-- sesudahnya epoch detik saat bergabung (FIFO) — jadi semua yang bergabung sebelum buka mendahului yang sesudahnya.
CREATE TABLE IF NOT EXISTS waiting_room_entries (
  event_id    uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  rank        double precision NOT NULL,
  joined_at   timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  expires_at  timestamptz,
  PRIMARY KEY (event_id, user_id),
  CONSTRAINT waiting_room_entries_admit_check CHECK ((admitted_at IS NULL) = (expires_at IS NULL))
);
-- Antrean menunggu per event menurut urutan (posisi & job admit). user_id = pemecah seri yang deterministik.
CREATE INDEX IF NOT EXISTS waiting_room_entries_queue_idx ON waiting_room_entries (event_id, rank, user_id) WHERE admitted_at IS NULL;

-- Satu baris per event yang pernah punya antrean: kunci baris untuk job admit (FOR UPDATE SKIP LOCKED, aman multi-replika)
-- dan jam laju masuk (`updated_at` = batas waktu yang sudah "dihitung" ke kuota masuk).
CREATE TABLE IF NOT EXISTS waiting_rooms (
  event_id         uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  admitted_through double precision,
  -- Kuantil rank antrean (100 batas persentil) + jumlah menunggu: dihitung job admit tiap tick HANYA bila antrean > batas posisi
  -- eksak; semua replika membaca dari sini (tanpa cache di memori, tanpa stampede).
  queue_total      integer,
  queue_bounds     double precision[],
  estimated_at     timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
