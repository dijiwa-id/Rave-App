import type { FastifyInstance } from 'fastify';
import { registerUserExport, type ServiceContext } from '@rave/service-kit';

/** Ekspor data pribadi (UU PDP) — dihimpun IAM di `/v1/me/export`. Kolom rahasia (kunci, hash) sengaja tidak diikutkan. */
export function userExportRoutes(app: FastifyInstance, { db }: ServiceContext) {
  registerUserExport(app, db, {
      notifications: { sql: `SELECT category, title, body, link, created_at, read_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC` },
      preferences: { sql: `SELECT * FROM preferences WHERE user_id = $1 ORDER BY category` },
      city: { sql: `SELECT city FROM user_cities WHERE user_id = $1` },
      artist_followed: { sql: `SELECT artist_id FROM artist_followers WHERE user_id = $1` },
  });
}
