-- Integrasi saweran Saweria (#51): dana mengalir langsung di Saweria; RAVE hanya menyimpan tautan, kunci verifikasi
-- webhook (terenkripsi), dan event notifikasi di chat. Tidak menyentuh finance.
CREATE TABLE saweria_integrations (
  id             uuid PRIMARY KEY,
  org_id         uuid NOT NULL UNIQUE,
  donation_url   text NOT NULL,
  webhook_token  varchar(64) NOT NULL UNIQUE,
  stream_key_enc text,
  is_enabled     boolean NOT NULL DEFAULT true,
  min_amount_idr bigint NOT NULL DEFAULT 5000 CHECK (min_amount_idr >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Alert saweran tidak punya pengguna RAVE → user_id boleh NULL (pesan TEXT tetap selalu berpengguna lewat API).
ALTER TABLE chat_messages ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE chat_messages
  ADD COLUMN message_type varchar(16) NOT NULL DEFAULT 'TEXT' CHECK (message_type IN ('TEXT','TIP_ALERT')),
  ADD COLUMN meta jsonb;
-- Idempotensi: webhook yang sama dikirim ulang (timeout) tidak menggandakan alert.
CREATE UNIQUE INDEX chat_tip_external_uidx ON chat_messages (stream_id, (meta->>'external_id')) WHERE meta->>'external_id' IS NOT NULL;
CREATE INDEX chat_tip_idx ON chat_messages (stream_id, id) WHERE message_type = 'TIP_ALERT';
