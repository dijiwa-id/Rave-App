-- RAVE Premium (B2C, prabayar per periode): satu langganan berbayar per pengguna + riwayat pesanan (baru, perpanjangan)
-- yang masing-masing ditagih lewat invoice purpose SUBSCRIPTION (metadata.product = 'rave_premium').
-- Masa member efektif ditulis iam (users.member_until); finance menyimpan cerminannya (`current_period_end`) dari
-- event iam.user.member_changed untuk menjadwalkan tagihan perpanjangan, masa tenggang, dan akhir langganan.
-- Tabel baru saja (tanpa mengubah data lama) → aman untuk produksi.
CREATE TABLE IF NOT EXISTS premium_subscriptions (
  user_id            uuid PRIMARY KEY,
  plan               text NOT NULL CHECK (plan IN ('INDIVIDUAL', 'STUDENT', 'DUO')),
  cycle              text NOT NULL CHECK (cycle IN ('MONTHLY', 'YEARLY')),
  status             text NOT NULL CHECK (status IN ('ACTIVE', 'PAST_DUE', 'EXPIRED', 'CANCELLED')),
  -- Akhir masa berbayar menurut iam (member_paid_until). NULL = pembayaran baru diterapkan, menunggu sinkron iam
  -- (job siklus hidup melewati baris ini sampai terisi).
  current_period_end timestamptz,
  grace_until        timestamptz,
  auto_renew         boolean NOT NULL DEFAULT true,
  -- Ganti paket/siklus di tengah periode berlaku di perpanjangan berikutnya (tanpa prorata / pengembalian dana).
  next_plan          text CHECK (next_plan IN ('INDIVIDUAL', 'STUDENT', 'DUO')),
  next_cycle         text CHECK (next_cycle IN ('MONTHLY', 'YEARLY')),
  started_at         timestamptz NOT NULL DEFAULT now(),
  -- Waktu pembayaran terakhir diterapkan: event iam yang lebih tua dari ini tidak boleh membatalkan langganan.
  activated_at       timestamptz NOT NULL DEFAULT now(),
  cancelled_at       timestamptz,
  cancel_reason      text,
  ended_at           timestamptz,
  -- Event iam.user.member_changed terakhir yang diterapkan (uuidv7, urut waktu) — event terlambat diabaikan.
  member_event_id    uuid,
  -- Periode yang sudah diberi tahu "perpanjangan ditahan" (verifikasi pelajar) — notifikasi sekali per periode.
  hold_notified_for  timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'PAST_DUE' OR grace_until IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS premium_subscriptions_due_idx ON premium_subscriptions (status, current_period_end);

CREATE TABLE IF NOT EXISTS premium_orders (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('NEW', 'RENEWAL')),
  plan          text NOT NULL CHECK (plan IN ('INDIVIDUAL', 'STUDENT', 'DUO')),
  cycle         text NOT NULL CHECK (cycle IN ('MONTHLY', 'YEARLY')),
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'VOID')),
  -- Harga normal (bulanan × 1 / × 12) — informasi potongan tahunan.
  list_price    bigint NOT NULL CHECK (list_price >= 0),
  -- Harga termasuk PPN = DPP + PPN (dibekukan saat terbit; tarif PPN tercatat di ppn_pct).
  total         bigint NOT NULL CHECK (total > 0),
  dpp           bigint NOT NULL CHECK (dpp >= 0),
  ppn           bigint NOT NULL CHECK (ppn >= 0),
  ppn_pct       numeric(5,2) NOT NULL,
  invoice_id    uuid UNIQUE,
  -- Masa yang dibeli, diisi saat iam menerapkan pembayaran (iam.user.member_changed reason SUBSCRIPTION).
  period_start  timestamptz,
  period_end    timestamptz,
  created_by    uuid,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  paid_at       timestamptz,
  CHECK (dpp + ppn = total)
);
CREATE INDEX IF NOT EXISTS premium_orders_user_idx ON premium_orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS premium_orders_paid_idx ON premium_orders (paid_at) WHERE status = 'PAID';
-- Paling banyak satu pesanan menunggu pembayaran per pengguna (checkout baru / tagihan perpanjangan membatalkan yang lama).
CREATE UNIQUE INDEX IF NOT EXISTS premium_orders_one_pending ON premium_orders (user_id) WHERE status = 'PENDING';
