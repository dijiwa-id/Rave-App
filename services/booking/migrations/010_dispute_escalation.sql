-- #11 (B6): sengketa OPEN tanpa putusan melewati tenggat → dieskalasi ke mediator (hanya penanda; dana tetap ditahan, tanpa refund otomatis).
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
CREATE INDEX IF NOT EXISTS disputes_open_unescalated_idx ON disputes (created_at) WHERE status = 'OPEN' AND escalated_at IS NULL;
