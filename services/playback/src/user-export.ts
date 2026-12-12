import type { FastifyInstance } from 'fastify';
import { registerUserExport, type ServiceContext } from '@rave/service-kit';

/** Ekspor data pribadi (UU PDP) — dihimpun IAM di `/v1/me/export`. Kolom rahasia (kunci, hash) sengaja tidak diikutkan. */
export function userExportRoutes(app: FastifyInstance, { db }: ServiceContext) {
  registerUserExport(app, db, {
      qualified_streams: { sql: `SELECT track_id, artist_id, city, played_ms, at, origin FROM qualified_streams WHERE user_id = $1 ORDER BY at DESC` },
      play_events: { sql: `SELECT type, track_id, episode_id, position_ms, played_ms, client_at, received_at FROM play_events WHERE user_id = $1 ORDER BY received_at DESC` },
      offline_licenses: { sql: `SELECT id, device_id, track_id, episode_id, status, issued_at, expires_at, revoked_at, revoke_reason FROM offline_licenses WHERE user_id = $1 ORDER BY issued_at DESC` },
      offline_plays: { sql: `SELECT track_id, episode_id, started_at_client, played_ms, received_at, status FROM offline_plays WHERE user_id = $1 ORDER BY received_at DESC` },
  });
}
