import type { FastifyInstance } from 'fastify';
import { INSIGHT_RANGES, fillDays, insightQueries, rangeDays, type PlaybackAnalytics, type PlaybackSummary } from '@rave/domain/insights';
import { requireServiceOnly, z, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
// Awal rentang = `days` hari kalender WIB termasuk hari ini (selaras kunci `date` agregat harian).
const SINCE = `(now() AT TIME ZONE 'Asia/Jakarta')::date - ($1::int - 1)`;
const TOP_TRACKS = 100; // dasar genre teratas (catalog memetakan track → genre)
const TOP_ARTISTS = 10;

/**
 * Agregat dasbor Super Admin (#120): hanya token service. Stream tidak mencurigakan saja. Deret & top-N membaca agregat harian
 * `agg_*_daily` (ditulis aggFlushJob, tertinggal ±5 dtk) agar murah; pendengar unik dari qualified_streams via indeks.
 */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'playback:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<PlaybackSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      // Pendengar unik 30 hari: loncat per user_id lewat indeks (user_id, at) — recursive "skip scan" portabel (tanpa DISTINCT
      // atas ratusan ribu baris: 587 → ±155 ms pada 1 jt stream × 5 rb pendengar).
      const [mau] = await q(
        `WITH RECURSIVE u(user_id) AS (
           (SELECT user_id FROM qualified_streams ORDER BY user_id LIMIT 1)
           UNION ALL
           SELECT (SELECT q.user_id FROM qualified_streams q WHERE q.user_id > u.user_id ORDER BY q.user_id LIMIT 1) FROM u WHERE u.user_id IS NOT NULL)
         SELECT count(*)::int AS n FROM u
          WHERE u.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM qualified_streams q WHERE q.user_id = u.user_id AND NOT q.suspicious AND q.at >= now() - interval '30 days')`,
      );
      // Deret & total dari agregat harian yang sudah ada (hanya stream tidak mencurigakan; hari WIB) — bukan memindai qualified_streams.
      const series = await q(
        `SELECT to_char(date, 'YYYY-MM-DD') AS date, sum(streams)::bigint AS value FROM agg_artist_daily WHERE date >= ${SINCE} GROUP BY 1`,
        [days],
      );
      const points = fillDays(series, days);
      return { listeners_mau: mau.n, streams: { in_range: points.reduce((a, p) => a + p.value, 0), series: points } };
    });
  });

  app.get('/internal/insights/analytics', only, async (req): Promise<PlaybackAnalytics> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const tracks = await q(`SELECT track_id, sum(streams)::int AS streams FROM agg_track_daily WHERE date >= ${SINCE} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_TRACKS}`, [days]);
      const artists = await q(`SELECT artist_id, sum(streams)::int AS streams FROM agg_artist_daily WHERE date >= ${SINCE} GROUP BY 1 HAVING sum(streams) > 0 ORDER BY 2 DESC, 1 LIMIT ${TOP_ARTISTS}`, [days]);
      return { top_tracks: tracks, top_artists: artists };
    });
  });
}
