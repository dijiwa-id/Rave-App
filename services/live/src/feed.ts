import type { FastifyInstance } from 'fastify';
import { badRequest, requireService, settings, type ServiceContext } from '@rave/service-kit';
import { FEED_LIMIT, FEED_TS_FMT, parseFeedQuery, type FeedItem } from '@rave/domain/feed';

/**
 * Sumber feed (docs/adr/0007). Hanya siaran PUBLIK (access = PUBLIC; siaran bertiket tidak diiklankan di feed).
 *  - /internal/feed/pinned: yang sedang mengudara (LIVE/INTERRUPTED), disematkan di atas halaman pertama.
 *  - /internal/feed: siaran yang sudah selesai dalam `feed.live_recent_days` hari terakhir (keyset by ended_at), tanpa kanal demo.
 */
const VIEWERS = `(SELECT count(*) FROM viewers v WHERE v.stream_id = s.id AND v.last_seen > now() - interval '30 seconds')::int`;

function out(r: any, pinned: boolean): FeedItem {
  const artist = r.artist_id ? { id: r.artist_id, name: r.artist_name, avatar_url: r.artist_image ?? null } : null;
  return {
    id: `live:${r.id}`,
    kind: 'live',
    occurred_at: r.occurred_at,
    title: r.title,
    subtitle: r.artist_name ?? r.org_name,
    image_url: r.cover_url ?? r.artist_image ?? null,
    ...(artist ? { actor: artist } : {}),
    target: { type: 'stream', id: r.id },
    meta: {
      is_live: pinned,
      status: r.status,
      viewers: pinned ? (r.viewers ?? 0) : 0,
      started_at: r.started_at,
      ended_at: r.ended_at,
      event: r.event_id ? { id: r.event_id, slug: r.event_slug, title: r.event_title, city: r.event_city } : null,
    },
    ...(pinned ? { pinned: true } : {}),
  };
}

export async function feedRoutes(app: FastifyInstance, { db }: ServiceContext) {
  app.get('/internal/feed/pinned', { preHandler: requireService }, async () => {
    const rows = await db.query(
      `SELECT s.*, to_char(coalesce(s.started_at, s.created_at) AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at, ${VIEWERS} AS viewers
         FROM streams s WHERE s.status IN ('LIVE','INTERRUPTED') AND s.access = 'PUBLIC'
        ORDER BY viewers DESC, s.started_at DESC, s.id LIMIT $1`,
      [FEED_LIMIT.pinnedMax],
    );
    return { data: rows.map((r: any) => out(r, true)) };
  });

  app.get('/internal/feed', { preHandler: requireService }, async (req) => {
    const q = parseFeedQuery(req.query as Record<string, unknown>);
    if (!q) throw badRequest('Parameter feed tidak valid');
    const days = settings.num('feed.live_recent_days');
    if (days <= 0) return { data: [] };
    const rows = await db.query(
      `SELECT s.*, to_char(s.ended_at AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at
         FROM streams s
        WHERE s.status = 'ENDED' AND s.access = 'PUBLIC' AND NOT s.is_demo AND s.ended_at IS NOT NULL
          AND s.ended_at > now() - make_interval(days => $4::int)
          AND ($1::timestamptz IS NULL OR (s.ended_at, s.id) < ($1::timestamptz, $2::uuid))
        ORDER BY s.ended_at DESC, s.id DESC LIMIT $3`,
      [q.before?.[0] ?? null, q.before?.[1] ?? null, q.limit, days],
    );
    return { data: rows.map((r: any) => out(r, false)) };
  });
}
