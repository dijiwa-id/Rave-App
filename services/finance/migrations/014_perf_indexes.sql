-- Indeks performa (hasil pemindaian): subquery job refund-dispatch per invoice (webhook PAID) dan job invoice-expiry (PENDING lewat jatuh tempo).
-- Hanya menambah indeks (aman diulang); tabel dibaca-tulis biasa selama pembuatan — jalankan saat lalu lintas rendah bila tabel sudah sangat besar.
CREATE INDEX IF NOT EXISTS pg_webhook_events_invoice_idx ON pg_webhook_events (invoice_id, status, received_at);
CREATE INDEX IF NOT EXISTS invoices_pending_due_idx ON invoices (due_at) WHERE status = 'PENDING';
