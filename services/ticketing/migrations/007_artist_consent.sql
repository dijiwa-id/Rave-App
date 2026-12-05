-- B3b (#12): artis harus menyetujui pencantuman di line-up event.
-- events.artist_ids = line-up TERSETUJUI (yang tampil publik & dinotifikasikan ke follower).
-- event_artist_requests = permintaan yang belum/tidak disetujui. Event lama: line-up yang ada dianggap sudah disetujui.
CREATE TABLE event_artist_requests (
  event_id     uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  artist_id    uuid NOT NULL,
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DECLINED')),
  requested_by uuid,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid,
  decided_at   timestamptz,
  note         text,
  PRIMARY KEY (event_id, artist_id)
);
CREATE INDEX event_artist_requests_artist_idx ON event_artist_requests (artist_id, status);
