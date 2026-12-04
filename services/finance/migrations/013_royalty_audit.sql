-- Jejak audit royalti: siapa membuka kembali periode, dan dari mana angka Premium berasal (tagihan nyata vs estimasi).
ALTER TABLE royalty_periods ADD COLUMN IF NOT EXISTS reopened_at timestamptz;
ALTER TABLE royalty_periods ADD COLUMN IF NOT EXISTS reopened_by uuid;
ALTER TABLE royalty_periods ADD COLUMN IF NOT EXISTS reopened_by_name text;
ALTER TABLE royalty_periods ADD COLUMN IF NOT EXISTS reopen_count int NOT NULL DEFAULT 0;
-- 'billing' = DPP pesanan Premium lunas per pengguna (historis, akurat); 'estimate' = estimasi dari keanggotaan saat ini (dev/seed).
ALTER TABLE royalty_periods ADD COLUMN IF NOT EXISTS premium_source text NOT NULL DEFAULT 'estimate';
