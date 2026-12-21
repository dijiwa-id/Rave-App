-- Kind integrasi baru: storage (S3 bucket). Hanya melebarkan CHECK (tidak mengubah data).
ALTER TABLE integrations DROP CONSTRAINT IF EXISTS integrations_kind_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_kind_check CHECK (kind IN ('email', 'whatsapp', 'payment', 'social', 'storage'));
