-- #116 tahap 2: antrean email "invoice lunas + PDF". Satu baris per invoice (PK) → satu email per invoice lunas,
-- betapa pun webhook/event diulang. Diisi dalam transaksi yang sama dengan penandaan pesanan PAID (applyPaid*);
-- pengiriman (render PDF + email) dilakukan job di luar transaksi. Expand-only; invoice lama tidak di-backfill.
CREATE TABLE IF NOT EXISTS invoice_emails (
  invoice_id      uuid PRIMARY KEY REFERENCES invoices(id),
  product         text NOT NULL CHECK (product IN ('PREMIUM','PRO')),
  order_id        uuid NOT NULL,
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','SKIPPED','FAILED')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz,
  last_error      text,
  provider        text,
  provider_ref    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX IF NOT EXISTS invoice_emails_due_idx ON invoice_emails (next_attempt_at) WHERE status = 'PENDING';
