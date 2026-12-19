-- Jejak pesan uji / uji koneksi WhatsApp dari dasbor, untuk batas laju yang tahan restart & multi-instance.
-- Tanpa nomor mentah: tujuan disimpan sebagai hash. Pertumbuhan dibatasi oleh batas laju itu sendiri (maks. ±500 baris/hari).
CREATE TABLE IF NOT EXISTS wa_test_sends (
  id        bigserial PRIMARY KEY,
  kind      text NOT NULL CHECK (kind IN ('send', 'conn')),
  actor_id  text NOT NULL,
  dest_hash text,
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_test_sends_kind_at_idx ON wa_test_sends (kind, at DESC);
CREATE INDEX IF NOT EXISTS wa_test_sends_dest_idx ON wa_test_sends (dest_hash, at DESC) WHERE dest_hash IS NOT NULL;
