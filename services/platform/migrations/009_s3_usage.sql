-- Kapasitas bucket S3 (ListObjectsV2 dijumlah oleh job latar belakang; S3 tak punya API kuota standar). Aditif.
-- Snapshot TERAKHIR per bucket aktif; tren memakai kolom baru di storage_samples (satu sampel per jam, nilai snapshot terakhir).
CREATE TABLE s3_usage_snapshots (
  target_key    text PRIMARY KEY,              -- "<endpoint_host>|<bucket>" (tanpa rahasia)
  bucket        text NOT NULL,
  endpoint_host text NOT NULL,
  status        text NOT NULL CHECK (status IN ('ok', 'list_denied', 'error')),
  used_bytes    bigint NOT NULL DEFAULT 0,     -- angka dari hitung SUKSES terakhir (dipertahankan saat gagal)
  objects       bigint NOT NULL DEFAULT 0,
  by_prefix     jsonb NOT NULL DEFAULT '[]',
  partial       boolean NOT NULL DEFAULT false, -- batas halaman/waktu tercapai: angka = batas bawah
  measured_at   timestamptz NOT NULL,          -- waktu percobaan terakhir
  last_ok_at    timestamptz,
  duration_ms   integer NOT NULL DEFAULT 0,
  error         text
);
ALTER TABLE storage_samples ADD COLUMN IF NOT EXISTS s3_used_bytes bigint;
