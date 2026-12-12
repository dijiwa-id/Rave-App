import type { FastifyInstance } from 'fastify';
import { registerUserExport, type ServiceContext } from '@rave/service-kit';

/** Ekspor data pribadi (UU PDP) — dihimpun IAM di `/v1/me/export`. Kolom rahasia (kunci, hash) sengaja tidak diikutkan. */
export function userExportRoutes(app: FastifyInstance, { db }: ServiceContext) {
  registerUserExport(app, db, {
      orders: { sql: `SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC` },
      order_items: { sql: `SELECT i.* FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.user_id = $1` },
      tickets: { sql: `SELECT id, order_id, event_id, ticket_type_id, holder_name, status, created_at FROM tickets WHERE user_id = $1 ORDER BY created_at DESC` },
      checkins: { sql: `SELECT c.* FROM checkins c JOIN tickets t ON t.id = c.ticket_id WHERE t.user_id = $1` },
  });
}
