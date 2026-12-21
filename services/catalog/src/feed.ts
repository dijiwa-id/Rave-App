import type { FastifyInstance } from 'fastify';
import { badRequest, requireService, type ServiceContext } from '@rave/service-kit';
import { FEED_TS_FMT, parseFeedQuery, type FeedItem } from '@rave/domain/feed';
import { EPISODE_VISIBLE } from './queries.js';

/**
 * Sumber feed (docs/adr/0007): episode podcast terbaru yang tayang (status PUBLISHED, show ACTIVE, published_at ≤ sekarang).
 * Audio fiksi (kind FICTION) tidak masuk — kategori feed "Podcast" hanya untuk podcast.
 */
export async function feedRoutes(app: FastifyInstance, { db }: ServiceContext) {
  app.get('/internal/feed', { preHandler: requireService }, async (req) => {
    const q = parseFeedQuery(req.query as Record<string, unknown>);
    if (!q) throw badRequest('Parameter feed tidak valid');
    const rows = await db.query(
      `SELECT e.id, e.title, e.description, e.duration_ms, e.is_premium, e.season, e.episode_number,
              coalesce(e.cover_url, s.cover_url) AS cover_url, s.id AS show_id, s.title AS show_title, s.publisher, s.category,
              to_char(e.published_at AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at
         FROM episodes e JOIN shows s ON s.id = e.show_id
        WHERE ${EPISODE_VISIBLE} AND s.kind = 'PODCAST' AND e.published_at <= now()
          AND ($1::timestamptz IS NULL OR (e.published_at, e.id) < ($1::timestamptz, $2::uuid))
        ORDER BY e.published_at DESC, e.id DESC LIMIT $3`,
      [q.before?.[0] ?? null, q.before?.[1] ?? null, q.limit],
    );
    const data: FeedItem[] = rows.map((e: any) => ({
      id: `podcast:${e.id}`,
      kind: 'podcast',
      occurred_at: e.occurred_at,
      title: e.title,
      subtitle: e.show_title,
      image_url: e.cover_url,
      target: { type: 'episode', id: e.id },
      meta: {
        show: { id: e.show_id, title: e.show_title, publisher: e.publisher, category: e.category },
        episode: { id: e.id, season: e.season, number: e.episode_number, duration_ms: e.duration_ms, is_premium: e.is_premium },
      },
    }));
    return { data };
  });
}
