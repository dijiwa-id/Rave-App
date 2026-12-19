-- S&K wajib-setuju sebelum akun baru dibuat lewat login sosial (#115): versi yang dicentang pengguna di klien
-- disimpan di sesi OAuth (web: oauth_flows; aplikasi: oauth_app_launches) dan dicocokkan dengan legal.terms_version
-- saat callback akan MEMBUAT akun. Nullable; baris lama tidak terpengaruh.
ALTER TABLE oauth_flows ADD COLUMN IF NOT EXISTS accept_terms_version text;
ALTER TABLE oauth_app_launches ADD COLUMN IF NOT EXISTS accept_terms_version text;
