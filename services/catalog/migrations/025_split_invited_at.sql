-- #25: kapan undangan persetujuan split terakhir dikirim (jeda kirim ulang; transparansi ke artis).
ALTER TABLE rights_shares ADD COLUMN IF NOT EXISTS invited_at timestamptz;
UPDATE rights_shares SET invited_at = created_at WHERE invited_at IS NULL AND email IS NOT NULL AND approved_at IS NULL;
