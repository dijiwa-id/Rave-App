-- #69: simpan kunci template + parameter mentah agar judul/isi dirender sesuai bahasa pembaca saat dibaca/dikirim.
-- title/body tetap diisi (render 'id') sebagai cadangan, rollback-safe, dan untuk ekspor data pengguna.
-- Baris lama (template NULL) tetap memakai title/body tersimpan. Tanpa backfill.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS template text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS params jsonb;
ALTER TABLE fanout_jobs ADD COLUMN IF NOT EXISTS template text;
ALTER TABLE fanout_jobs ADD COLUMN IF NOT EXISTS params jsonb;
