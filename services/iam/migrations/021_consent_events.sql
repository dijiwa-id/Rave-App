-- Riwayat persetujuan (UU PDP): jejak append-only setiap perubahan consent — bukti kapan, untuk tujuan apa, versi
-- kebijakan mana. `consents` tetap status terkini; tabel ini TIDAK ikut terhapus saat akun dihapus (bukti
-- kepatuhan, hanya berisi uuid pseudonim, tanpa data pribadi).
CREATE TABLE IF NOT EXISTS consent_events (
  id             bigserial PRIMARY KEY,
  user_id        uuid NOT NULL,
  purpose        text NOT NULL,
  policy_version text NOT NULL,
  granted        boolean NOT NULL,
  channel        text NOT NULL DEFAULT 'app',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consent_events_user_idx ON consent_events (user_id, created_at DESC, id DESC);

-- Isi awal dari status terkini agar riwayat tidak kosong untuk pengguna lama.
INSERT INTO consent_events (user_id, purpose, policy_version, granted, channel, created_at)
SELECT user_id, purpose, policy_version, granted, 'backfill', updated_at FROM consents
WHERE NOT EXISTS (SELECT 1 FROM consent_events);
