-- Indeks performa (hasil pemindaian): tickets.order_id (refund, kuotasi refund, pembatalan event) tidak berindeks sehingga seq scan per order;
-- dashboard gate menghitung scan gagal per event di tabel yang tumbuh setiap scan.
CREATE INDEX IF NOT EXISTS tickets_order_idx ON tickets (order_id);
CREATE INDEX IF NOT EXISTS scan_attempts_event_failed_idx ON scan_attempts (event_id) WHERE NOT ok;
