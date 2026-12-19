-- Bukti persetujuan S&K (#115): IP & user-agent saat persetujuan (dipangkas) + client asal di sesi OAuth.
-- Kolom nullable; peristiwa lama tidak berubah (trigger append-only 022 hanya melarang UPDATE/DELETE, bukan ALTER).
ALTER TABLE consent_events ADD COLUMN IF NOT EXISTS ip text;
ALTER TABLE consent_events ADD COLUMN IF NOT EXISTS user_agent text;
ALTER TABLE oauth_flows ADD COLUMN IF NOT EXISTS client text;
