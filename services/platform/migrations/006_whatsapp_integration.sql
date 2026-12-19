-- WhatsApp sebagai jenis integrasi keempat (Meta Cloud API / webhook BSP) — diatur Super Admin seperti email & payment.
ALTER TABLE integrations DROP CONSTRAINT IF EXISTS integrations_kind_check;
ALTER TABLE integrations ADD CONSTRAINT integrations_kind_check CHECK (kind IN ('email', 'whatsapp', 'payment', 'social'));
