-- #26 tahap 2: check-in offline. Scan yang diantrekan perangkat gate disinkronkan belakangan; idempoten per client_id.
ALTER TABLE checkins ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'online' CHECK (source IN ('online','offline'));
ALTER TABLE checkins ADD COLUMN IF NOT EXISTS synced_at timestamptz;
ALTER TABLE scan_attempts ADD COLUMN IF NOT EXISTS client_id text;
ALTER TABLE scan_attempts ADD COLUMN IF NOT EXISTS scanned_at timestamptz;   -- waktu scan di perangkat (offline); NULL = online
ALTER TABLE scan_attempts ADD COLUMN IF NOT EXISTS device_id text;
CREATE UNIQUE INDEX IF NOT EXISTS scan_attempts_client_uniq ON scan_attempts (event_id, client_id) WHERE client_id IS NOT NULL;
-- Unduhan paket offline (berisi kunci gerbang tiket) dicatat untuk audit.
CREATE TABLE IF NOT EXISTS checkin_packs (
  id            bigserial PRIMARY KEY,
  event_id      uuid NOT NULL,
  downloaded_by uuid NOT NULL,
  tickets       int  NOT NULL,
  valid_until   timestamptz NOT NULL,
  ip            text,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checkin_packs_event_idx ON checkin_packs (event_id, at DESC);
