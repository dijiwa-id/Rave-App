-- Status pengiriman WhatsApp dari webhook Meta (terkirim/dibaca/gagal). Hanya metadata: TIDAK menyimpan isi pesan atau kode OTP;
-- nomor penerima disimpan termasking (4 digit terakhir). Satu baris per pesan (wamid); pembaruan monoton sehingga event
-- yang datang ulang/terbalik urutan tidak memundurkan status (idempoten).
CREATE TABLE IF NOT EXISTS wa_message_status (
  wamid           text PRIMARY KEY,
  status          text NOT NULL CHECK (status IN ('sent', 'delivered', 'read', 'failed')),
  status_rank     smallint NOT NULL,
  recipient_masked text,
  error_code      integer,
  error_title     text,
  status_at       timestamptz NOT NULL,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- Pembersihan retensi & ringkasan 24 jam per status.
CREATE INDEX IF NOT EXISTS wa_message_status_updated_idx ON wa_message_status (updated_at);

-- Menautkan status gagal-asinkron ke baris antrean (provider_ref = wamid). Parsial: hanya kiriman lewat Meta.
CREATE INDEX IF NOT EXISTS deliveries_meta_ref_idx ON deliveries (provider_ref) WHERE provider = 'meta' AND provider_ref IS NOT NULL;
