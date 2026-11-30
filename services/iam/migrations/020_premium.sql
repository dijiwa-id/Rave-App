-- RAVE Premium (B2C): iam tetap satu-satunya penulis masa member efektif (users.member_type / member_until / premium).
-- Kolom baru nullable tanpa default → instan, tanpa backfill (data lama: member_source NULL = pemberian manual/seed).
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_source text;
-- Akhir masa BERBAYAR (tanpa masa tenggang). Dalam tenggang member_until > member_paid_until; perpanjangan dihitung
-- dari max(sekarang, member_paid_until) agar hari tenggang tidak menjadi masa gratis tambahan.
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_paid_until timestamptz;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_member_source_chk CHECK (member_source IN ('ADMIN', 'SUBSCRIPTION', 'TRIAL', 'DUO'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Pembayaran langganan (pesanan finance) yang sudah diterapkan ke masa member — idempoten per pesanan.
CREATE TABLE IF NOT EXISTS premium_applied (
  order_id     uuid PRIMARY KEY,
  user_id      uuid NOT NULL,
  plan         text NOT NULL,
  cycle        text NOT NULL,
  period_start timestamptz,
  period_end   timestamptz,
  applied_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS premium_applied_user_idx ON premium_applied (user_id);

-- Masa coba (sekali per akun). converted_at = pembayaran pertama setelah masa coba (laporan trial → bayar).
CREATE TABLE IF NOT EXISTS premium_trials (
  user_id      uuid PRIMARY KEY REFERENCES users (id),
  days         int NOT NULL CHECK (days > 0),
  started_at   timestamptz NOT NULL DEFAULT now(),
  ends_at      timestamptz NOT NULL,
  converted_at timestamptz
);
-- Sidik identitas (HMAC-SHA256 ber-kunci server atas email/nomor ternormalisasi) yang sudah memakai masa coba.
-- Tanpa user_id & tidak dihapus saat akun dihapus: mencegah masa coba berulang lewat hapus akun + daftar ulang.
CREATE TABLE IF NOT EXISTS premium_trial_identities (
  identity_hash text PRIMARY KEY,
  claimed_at    timestamptz NOT NULL DEFAULT now()
);

-- Verifikasi status pelajar/mahasiswa. Bukti (foto kartu pelajar/KTM) terenkripsi AES-256-GCM dan DIHAPUS saat
-- pengajuan diputuskan/dibatalkan (data minimum: yang tersisa hanya institusi, keputusan, dan masa berlaku).
CREATE TABLE IF NOT EXISTS student_verifications (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES users (id),
  status             text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'REVOKED')),
  institution        text NOT NULL,
  document_enc       text,
  document_type      text CHECK (document_type IN ('image/jpeg', 'image/png', 'application/pdf')),
  document_size      int,
  document_sha256    text,
  document_purged_at timestamptz,
  reason             text,
  valid_until        timestamptz,
  decided_by         uuid,
  decided_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'APPROVED' OR valid_until IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS student_verifications_one_pending ON student_verifications (user_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS student_verifications_user_idx ON student_verifications (user_id, created_at DESC);

-- Duo: pemilik paket Duo mengundang satu akun (email). Satu Duo terbuka per pemilik; satu akun hanya anggota satu Duo.
CREATE TABLE IF NOT EXISTS duo_invites (
  id          uuid PRIMARY KEY,
  owner_id    uuid NOT NULL REFERENCES users (id),
  email       text NOT NULL,
  member_id   uuid REFERENCES users (id),
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED', 'REVOKED', 'LEFT', 'ENDED')),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  ended_at    timestamptz,
  end_reason  text,
  CHECK (status <> 'ACCEPTED' OR member_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS duo_invites_owner_open ON duo_invites (owner_id) WHERE status IN ('PENDING', 'ACCEPTED');
CREATE UNIQUE INDEX IF NOT EXISTS duo_invites_member_active ON duo_invites (member_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS duo_invites_email_pending ON duo_invites (email) WHERE status = 'PENDING';
