-- Kinerja: watchdog live (tiap 3 dtk per replika) memuat kunci siaran `WHERE status <> 'ENDED'`.
-- `<>` tidak bisa memakai streams_status_idx, dan siaran ENDED menumpuk selamanya → seq scan terus-menerus.
CREATE INDEX IF NOT EXISTS streams_not_ended_idx ON streams (id) INCLUDE (stream_key_hash, is_demo) WHERE status <> 'ENDED';
