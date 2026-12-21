import type { FastifyInstance } from 'fastify';
import { badRequest, callService, requireService, type Db, type ServiceContext } from '@rave/service-kit';
import { FEED_TS_FMT, parseFeedQuery, type FeedItem, type FeedPos } from '@rave/domain/feed';
import { hydrateTracks } from './hydrate.js';

/**
 * Sumber feed (docs/adr/0007): playlist PUBLIK buatan pengguna.
 *
 * Syarat tayang: visibility = PUBLIC (COLLAB/PRIVATE tidak), bukan editorial (itu kurasi RAVE, ada di Beranda),
 * minimal 1 lagu, dan akun pemilik aktif — iam yang memutuskan (tidak dibekukan, tidak dihapus/dianonimkan UU PDP);
 * nama & avatar diambil dari iam saat ini (bukan `owner_name` salinan lama) dan hanya itu yang keluar.
 * `occurred_at` = created_at (tidak berubah → keyset stabil; edit isi tidak membuat playlist "naik lagi").
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROUNDS = 6;
const SCAN = 100;

export type ProfileLookup = (ids: string[]) => Promise<Map<string, { name: string; avatar_url: string | null }>>;
export type CoverLookup = (trackIds: string[]) => Promise<Map<string, string | null>>;

const iamProfiles: ProfileLookup = async (ids) => {
  const r = await callService<{ data: { id: string; name: string; avatar_url: string | null }[] }>('library', 'iam', '/internal/users/public-profiles', { method: 'POST', body: { ids } });
  return new Map((r.data ?? []).map((p) => [p.id, p]));
};
const catalogCovers: CoverLookup = async (trackIds) => {
  const tracks = await hydrateTracks(trackIds);
  return new Map(trackIds.map((id) => [id, tracks.get(id)?.release.cover_url ?? null]));
};

export async function feedPlaylists(
  db: Pick<Db, 'query'>,
  q: { limit: number; before: FeedPos | null },
  deps: { profiles?: ProfileLookup; covers?: CoverLookup } = {},
): Promise<FeedItem[]> {
  const profiles = deps.profiles ?? iamProfiles;
  const covers = deps.covers ?? catalogCovers;
  const out: any[] = [];
  let before = q.before;
  const profileOf = new Map<string, { name: string; avatar_url: string | null }>();
  const asked = new Set<string>(); // pemilik yang sudah ditanyakan ke iam (termasuk yang tidak aktif)
  for (let round = 0; round < MAX_ROUNDS && out.length < q.limit; round++) {
    const rows = await db.query<any>(
      `SELECT p.id, p.owner_id, p.title, p.description, p.cover_url, p.tags,
              to_char(p.created_at AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at,
              (SELECT count(*)::int FROM playlist_items i WHERE i.playlist_id = p.id) AS track_count,
              (SELECT i.track_id FROM playlist_items i WHERE i.playlist_id = p.id ORDER BY i.position LIMIT 1) AS first_track
         FROM playlists p
        WHERE p.visibility = 'PUBLIC' AND NOT p.is_editorial
          AND EXISTS (SELECT 1 FROM playlist_items i WHERE i.playlist_id = p.id)
          AND ($1::timestamptz IS NULL OR (p.created_at, p.id) < ($1::timestamptz, $2::uuid))
        ORDER BY p.created_at DESC, p.id DESC LIMIT $3`,
      [before?.[0] ?? null, before?.[1] ?? null, SCAN],
    );
    if (!rows.length) break;
    before = [rows[rows.length - 1].occurred_at, rows[rows.length - 1].id];
    const owners = [...new Set(rows.map((r) => String(r.owner_id)).filter((o) => UUID_RE.test(o) && !asked.has(o)))];
    for (const o of owners) asked.add(o);
    if (owners.length) for (const [k, v] of await profiles(owners)) profileOf.set(k, v);
    for (const r of rows) {
      if (profileOf.has(String(r.owner_id)) && out.length < q.limit) out.push(r);
    }
    if (rows.length < SCAN) break;
  }
  const needCover = out.filter((r) => !r.cover_url && r.first_track).map((r) => r.first_track as string);
  const cover = needCover.length ? await covers(needCover).catch(() => new Map<string, string | null>()) : new Map<string, string | null>();
  return out.map((r) => {
    const owner = profileOf.get(String(r.owner_id))!;
    return {
      id: `playlist:${r.id}`,
      kind: 'playlist',
      occurred_at: r.occurred_at,
      title: r.title,
      subtitle: r.description || null,
      image_url: r.cover_url ?? cover.get(r.first_track) ?? null,
      actor: { id: r.owner_id, name: owner.name, avatar_url: owner.avatar_url },
      target: { type: 'playlist', id: r.id },
      meta: { track_count: r.track_count, tags: r.tags ?? [] },
    } satisfies FeedItem;
  });
}

export function feedRoutes(app: FastifyInstance, { db }: ServiceContext) {
  app.get('/internal/feed', { preHandler: requireService }, async (req) => {
    const q = parseFeedQuery(req.query as Record<string, unknown>);
    if (!q) throw badRequest('Parameter feed tidak valid');
    return { data: await feedPlaylists(db, q) };
  });
}
