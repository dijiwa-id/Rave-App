-- Moderasi tingkat acara: perubahan metadata acara yang sudah tayang (judul, penerbit, deskripsi, sampul, kategori, label eksplisit,
-- peringatan konten, jenis) tidak langsung berlaku bila `podcast.require_review` aktif — disimpan di sini sampai moderator menyetujui.
-- Kolom baru nullable, tanpa backfill → aman untuk produksi.
ALTER TABLE shows ADD COLUMN IF NOT EXISTS pending_changes jsonb;
ALTER TABLE shows ADD COLUMN IF NOT EXISTS pending_at timestamptz;
ALTER TABLE shows ADD COLUMN IF NOT EXISTS pending_note text;
CREATE INDEX IF NOT EXISTS shows_pending_idx ON shows (pending_at) WHERE pending_changes IS NOT NULL;
