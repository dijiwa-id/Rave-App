import type { FastifyInstance } from 'fastify';
import { registerUserExport, type ServiceContext } from '@rave/service-kit';

/** Ekspor data pribadi (UU PDP) — dihimpun IAM di `/v1/me/export`. Kolom rahasia (kunci, hash) sengaja tidak diikutkan. */
export function userExportRoutes(app: FastifyInstance, { db }: ServiceContext) {
  registerUserExport(app, db, {
      likes: { sql: `SELECT track_id, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC` },
      follows: { sql: `SELECT artist_id, created_at FROM follows WHERE user_id = $1 ORDER BY created_at DESC` },
      saved_releases: { sql: `SELECT release_id, created_at FROM saved_releases WHERE user_id = $1 ORDER BY created_at DESC` },
      playlists: { sql: `SELECT * FROM playlists WHERE owner_id = $1::text ORDER BY updated_at DESC` },
      playlist_items: { sql: `SELECT i.* FROM playlist_items i JOIN playlists p ON p.id = i.playlist_id WHERE p.owner_id = $1::text ORDER BY i.playlist_id, i.position` },
      playlist_collaborations: { sql: `SELECT playlist_id FROM playlist_collaborators WHERE user_id = $1` },
      listening_history: { sql: `SELECT * FROM listening_history WHERE user_id = $1 ORDER BY played_at DESC` },
  });
}
