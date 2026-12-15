-- #10 kriteria 3: nama pemilik rekening wajib cocok dengan nama KYC terverifikasi (expand-only).
-- review_status: matched | needs_review | approved | rejected | legacy
--   legacy = rekening yang sudah terdaftar sebelum kebijakan ini; TIDAK memblokir payout lama (tinjauan dilakukan
--   saat rekening/nama pemilik diubah berikutnya). Default baris baru = needs_review (gagal aman bila ada kode lama
--   yang masih meng-insert selama rolling deploy).
ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS review_status text;
UPDATE bank_accounts SET review_status = 'legacy' WHERE review_status IS NULL;
ALTER TABLE bank_accounts ALTER COLUMN review_status SET DEFAULT 'needs_review';
ALTER TABLE bank_accounts ALTER COLUMN review_status SET NOT NULL;
ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS review_reason text;
ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS reviewed_by text;
ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS review_note text;
DO $$ BEGIN
  ALTER TABLE bank_accounts ADD CONSTRAINT bank_accounts_review_status_chk
    CHECK (review_status IN ('matched','needs_review','approved','rejected','legacy'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS bank_accounts_review_idx ON bank_accounts (updated_at) WHERE review_status = 'needs_review';

-- Payout membawa snapshot status tinjauan rekening saat diminta (NULL = payout lama, tidak ditahan).
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS bank_hash text;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS bank_review text;
