-- #116: pencarian jejak audit per objek (mis. riwayat unduhan invoice oleh admin). Tabel append-only & kecil → indeks biasa aman.
CREATE INDEX IF NOT EXISTS audit_logs_entity_id_action_idx ON audit_logs (entity_id, action);
