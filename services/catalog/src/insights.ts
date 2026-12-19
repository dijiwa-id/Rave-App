import type { FastifyInstance } from 'fastify';
import { INSIGHT_RANGES, insightQueries, rangeDays, type CatalogEntities, type CatalogSummary } from '@rave/domain/insights';
import { requireServiceOnly, z, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
const Ids = z.string().max(4000).default('').transform((s) => s.split(',').filter(Boolean)).pipe(z.array(z.string().uuid()).max(100));
const E = z.object({ tracks: Ids, artists: Ids });

/** Agregat dasbor Super Admin (#120) — hanya token service. `entities` hanya menyingkap entitas PUBLIK (rilis LIVE). */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'catalog:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<CatalogSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const [r] = await q(
        `SELECT (SELECT count(*) FROM artists)::int AS artists,
                (SELECT count(*) FROM tracks t JOIN releases r ON r.id = t.release_id WHERE r.status = 'LIVE')::int AS tracks_live,
                (SELECT count(*) FROM releases WHERE status = 'LIVE' AND published_at >= now() - make_interval(days => $1))::int AS releases_new,
                (SELECT count(*) FROM releases WHERE status = 'IN_REVIEW')::int AS in_review`,
        [days],
      );
      return { artists: r.artists, tracks_live: r.tracks_live, releases_new_in_range: r.releases_new, queues: { releases_in_review: r.in_review } };
    });
  });

  // Nama lagu/artis untuk id dari playback. Id bukan publik (rilis belum LIVE / diturunkan) → tidak dikembalikan.
  app.get('/internal/insights/entities', only, async (req): Promise<CatalogEntities> => {
    const { tracks, artists } = E.parse(req.query ?? {});
    return insightQueries(db, async (q) => ({
      tracks: tracks.length
        ? await q(
            `SELECT t.id, t.title, a.name AS artist_name, r.genre FROM tracks t JOIN releases r ON r.id = t.release_id AND r.status = 'LIVE' JOIN artists a ON a.id = t.artist_id WHERE t.id = ANY($1::uuid[])`,
            [tracks],
          )
        : [],
      artists: artists.length
        ? await q(`SELECT a.id, a.name FROM artists a WHERE a.id = ANY($1::uuid[]) AND EXISTS (SELECT 1 FROM releases r WHERE r.artist_id = a.id AND r.status = 'LIVE')`, [artists])
        : [],
    }));
  });
}
