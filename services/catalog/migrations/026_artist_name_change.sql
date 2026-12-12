-- Ubah nama artis dari Studio: artis terverifikasi lewat pengajuan yang ditinjau admin (qc.review). Slug tidak berubah.
ALTER TABLE artists ADD COLUMN IF NOT EXISTS pending_name text;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS pending_name_at timestamptz;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS pending_name_by text;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS name_review_note text;
CREATE INDEX IF NOT EXISTS artists_pending_name_idx ON artists (pending_name_at) WHERE pending_name IS NOT NULL;
