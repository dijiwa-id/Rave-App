-- #38: penyelesaian upload atomik — klaim `completing_at` mencegah dua `complete`/PUT paralel memproses upload yang sama.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS completing_at timestamptz;
