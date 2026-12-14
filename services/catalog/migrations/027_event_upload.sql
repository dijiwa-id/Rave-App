-- Poster event (promotor/venue) diunggah lewat /v1/studio/uploads dengan purpose 'event' + org_id (org pemilik).
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS org_id uuid;
ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_purpose_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_purpose_check CHECK (purpose IN ('release', 'playlist', 'category', 'podcast', 'ad', 'avatar', 'news', 'event'));
