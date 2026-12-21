import type { FastifyInstance } from 'fastify';
import { badRequest, requireService, type ServiceContext } from '@rave/service-kit';
import { FEED_TS_FMT, parseFeedQuery, type FeedItem } from '@rave/domain/feed';

/**
 * Sumber feed (agregator di service platform, docs/adr/0007): event terbit yang belum berakhir, terbaru dulu.
 * Hanya status PUBLISHED (draf/batal/selesai tidak pernah masuk) — pengecekan "publik" sama dengan GET /v1/ticketing/events.
 */
export async function feedRoutes(app: FastifyInstance, { db }: ServiceContext) {
  app.get('/internal/feed', { preHandler: requireService }, async (req) => {
    const q = parseFeedQuery(req.query as Record<string, unknown>);
    if (!q) throw badRequest('Parameter feed tidak valid');
    const rows = await db.query(
      `SELECT e.id, e.slug, e.title, e.poster_url, e.city, e.venue_name, e.starts_at, e.ends_at,
              to_char(e.published_at AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at,
              (SELECT min(price) FROM ticket_types t WHERE t.event_id = e.id)::text AS min_price
         FROM events e
        WHERE e.status = 'PUBLISHED' AND e.published_at IS NOT NULL AND e.ends_at >= now()
          AND ($1::timestamptz IS NULL OR (e.published_at, e.id) < ($1::timestamptz, $2::uuid))
        ORDER BY e.published_at DESC, e.id DESC LIMIT $3`,
      [q.before?.[0] ?? null, q.before?.[1] ?? null, q.limit],
    );
    const data: FeedItem[] = rows.map((e: any) => ({
      id: `event:${e.id}`,
      kind: 'event',
      occurred_at: e.occurred_at,
      title: e.title,
      subtitle: e.venue_name,
      image_url: e.poster_url,
      target: { type: 'event', id: e.id, slug: e.slug },
      meta: { starts_at: e.starts_at, ends_at: e.ends_at, city: e.city, venue_name: e.venue_name, min_price: e.min_price === null ? null : Number(e.min_price) },
    }));
    return { data };
  });
}
