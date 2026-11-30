-- Kinerja: refresh_tokens tumbuh ~1 baris/15 mnt per pengguna aktif (retensi 30+7 hari).
-- Tanpa indeks ini, cabut sesi per pengguna (MFA, hapus akun, suspend admin), ON DELETE CASCADE dari users,
-- dan pembersihan kedaluwarsa tiap 10 mnt semuanya full scan.
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx ON refresh_tokens (expires_at);
