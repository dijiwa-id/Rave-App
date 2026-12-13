-- #26: penjualan per kategori punya batas akhir (sale_ends_at), selain sale_starts_at yang sudah ada.
ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS sale_ends_at timestamptz;
ALTER TABLE ticket_types DROP CONSTRAINT IF EXISTS ticket_types_sale_window_check;
ALTER TABLE ticket_types ADD CONSTRAINT ticket_types_sale_window_check
  CHECK (sale_ends_at IS NULL OR sale_starts_at IS NULL OR sale_ends_at > sale_starts_at);
