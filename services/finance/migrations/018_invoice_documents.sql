-- #116 tahap 2 (keputusan pemilik 12-21): invoice PDF lunas DISIMPAN PERMANEN. PDF dirender sekali, byte-nya disimpan di storage
-- (bucket S3 / volume lokal; kunci content-addressed `invoices/<invoice_id>/<sha256>.pdf`), baris ini mencatat metadatanya.
-- PK invoice_id = satu versi per invoice (penyimpan paralel: yang kalah dibuang). Tidak pernah diubah/dihapus (trigger).
-- Expand-only; invoice lunas lama diisi malas (lazy) saat pertama diunduh/dikirim — tanpa backfill.
CREATE TABLE IF NOT EXISTS invoice_documents (
  invoice_id  uuid PRIMARY KEY REFERENCES invoices(id),
  storage_key text NOT NULL,
  sha256      char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes  bigint NOT NULL CHECK (size_bytes > 0),
  locale      text NOT NULL CHECK (locale IN ('id','en')),
  rendered_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION invoice_documents_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'invoice_documents bersifat append-only'; END $$;
DROP TRIGGER IF EXISTS invoice_documents_no_change ON invoice_documents;
CREATE TRIGGER invoice_documents_no_change BEFORE UPDATE OR DELETE ON invoice_documents FOR EACH ROW EXECUTE FUNCTION invoice_documents_immutable();
