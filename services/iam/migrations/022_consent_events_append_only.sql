-- consent_events = bukti persetujuan (UU PDP): append-only. UPDATE dan DELETE ditolak di level basis data, termasuk
-- untuk peran aplikasi. Tidak ada FK dari/ke tabel ini, dan anonymizeUser / alur hapus akun tidak menyentuhnya
-- (hanya `consents` yang dihapus; riwayat ini sengaja bertahan sebagai bukti, hanya berisi uuid pseudonim).
CREATE OR REPLACE FUNCTION consent_events_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'consent_events bersifat append-only (% ditolak)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS consent_events_no_update_delete ON consent_events;
CREATE TRIGGER consent_events_no_update_delete
  BEFORE UPDATE OR DELETE ON consent_events
  FOR EACH ROW EXECUTE FUNCTION consent_events_immutable();

-- TRUNCATE tidak memicu trigger baris: tutup juga lewat trigger statement.
DROP TRIGGER IF EXISTS consent_events_no_truncate ON consent_events;
CREATE TRIGGER consent_events_no_truncate
  BEFORE TRUNCATE ON consent_events
  FOR EACH STATEMENT EXECUTE FUNCTION consent_events_immutable();
