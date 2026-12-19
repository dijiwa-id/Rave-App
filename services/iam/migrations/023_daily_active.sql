-- Dasbor Super Admin (#120): pengguna aktif harian.
-- refresh_tokens (~1,2 jt baris pada 5 rb pengguna × 37 hari) tidak layak di-DISTINCT per hari tiap muat dasbor (1,2–1,7 dtk).
-- Rangkuman per hari WIB disimpan kecil (1 baris/hari, tidak ikut pembersihan 37 hari ⇒ riwayat > 30 hari terkumpul seiring waktu),
-- diperbarui job `daily-active`. Aditif: tabel & indeks baru; tidak ada kolom lama yang diubah.
CREATE TABLE IF NOT EXISTS daily_active (
  day         date PRIMARY KEY,                       -- hari kalender WIB
  users       integer NOT NULL CHECK (users >= 0),    -- pengguna unik dengan refresh token baru pada hari itu
  computed_at timestamptz NOT NULL DEFAULT now()
);

-- refresh_tokens ditulis berurutan waktu → BRIN kecil cukup untuk menghitung rentang pendek (hari ini/kemarin).
CREATE INDEX IF NOT EXISTS refresh_tokens_created_brin ON refresh_tokens USING brin (created_at);

-- Backfill 30 hari terakhir (hari paling lama dalam retensi bisa parsial → tidak dimasukkan).
INSERT INTO daily_active (day, users)
SELECT (created_at AT TIME ZONE 'Asia/Jakarta')::date AS d, count(DISTINCT user_id)::int
  FROM refresh_tokens
 WHERE (created_at AT TIME ZONE 'Asia/Jakarta')::date >= (now() AT TIME ZONE 'Asia/Jakarta')::date - 30
 GROUP BY 1
ON CONFLICT (day) DO NOTHING;
