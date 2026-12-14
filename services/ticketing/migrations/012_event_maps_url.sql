-- Tautan peta (Google Maps) lokasi venue; opsional. Divalidasi di API (https + host Google Maps).
ALTER TABLE events ADD COLUMN IF NOT EXISTS maps_url text;
