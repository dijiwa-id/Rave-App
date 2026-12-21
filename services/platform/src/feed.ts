import type { FastifyInstance } from 'fastify';
import { badRequest, callService, reqLocale, settings, z, type Db, type ServiceContext } from '@rave/service-kit';
import {
  CATEGORY_KINDS,
  FEED_CATEGORIES,
  FEED_LIMIT,
  FEED_TS_FMT,
  decodeFeedCursor,
  encodeFeedCursor,
  mergeFeed,
  type FeedCursor,
  type FeedItem,
  type FeedKind,
  type FeedPos,
} from '@rave/domain/feed';
import { localizeNews, type NewsContent } from '@rave/domain/news';

/**
 * GET /v1/feed — agregator "aktivitas terbaru RAVE" (docs/adr/0007). Publik (tamu boleh), hanya konten yang memang publik.
 * Setiap jenis punya sumbernya: playlist (library), event (ticketing), live (live), podcast (catalog), berita (lokal).
 * Platform tidak membaca schema service lain — memanggil `/internal/feed` mereka (service token), paralel, timeout pendek.
 */

const SOURCE_TIMEOUT_MS = 3000;
const CACHE_MAX_ENTRIES = 200;

const SOURCE: Record<Exclude<FeedKind, 'news'>, { svc: 'library' | 'ticketing' | 'live' | 'catalog'; module?: string }> = {
  playlist: { svc: 'library' },
  event: { svc: 'ticketing', module: 'modules.ticketing' },
  live: { svc: 'live', module: 'modules.live' },
  podcast: { svc: 'catalog', module: 'modules.podcasts' },
};

const query = z.object({
  category: z.enum(FEED_CATEGORIES).default('all'),
  cursor: z.string().max(1500).optional(),
  limit: z.coerce.number().int().min(1).max(FEED_LIMIT.max).default(FEED_LIMIT.default),
});

/** Berita tayang (published & published_at ≤ now) — sama dengan GET /v1/platform/news. */
export async function feedNews(db: Pick<Db, 'query'>, q: { limit: number; before: FeedPos | null }, lang: string): Promise<FeedItem[]> {
  const rows = await db.query<any>(
    `SELECT id, slug, category, content, image_url, author, read_min, featured, to_char(published_at AT TIME ZONE 'UTC', '${FEED_TS_FMT}') AS occurred_at
       FROM news_articles
      WHERE status = 'published' AND published_at <= now()
        AND ($1::timestamptz IS NULL OR (published_at, id) < ($1::timestamptz, $2::uuid))
      ORDER BY published_at DESC, id DESC LIMIT $3`,
    [q.before?.[0] ?? null, q.before?.[1] ?? null, q.limit],
  );
  return rows.map((r) => {
    const t = localizeNews(r.content as NewsContent, lang);
    return {
      id: `news:${r.id}`,
      kind: 'news',
      occurred_at: r.occurred_at,
      title: t.title,
      subtitle: t.excerpt || null,
      image_url: r.image_url ?? null,
      target: { type: 'article', id: r.id, slug: r.slug },
      meta: { category: r.category, author: r.author, read_min: r.read_min, featured: r.featured },
    } satisfies FeedItem;
  });
}

const withTimeout = <T>(p: Promise<T>) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), SOURCE_TIMEOUT_MS).unref())]);

export interface FeedResult {
  data: FeedItem[];
  next_cursor: string | null;
  /** Jenis yang gagal dimuat sementara (hanya kategori `all`); klien cukup menampilkan sisanya. */
  degraded?: FeedKind[];
}

export interface FeedDeps {
  news: (q: { limit: number; before: FeedPos | null }, lang: string) => Promise<FeedItem[]>;
  source: (kind: Exclude<FeedKind, 'news'>, path: string) => Promise<FeedItem[]>;
}

export async function buildFeed(
  p: { category: (typeof FEED_CATEGORIES)[number]; cursor: FeedCursor; first: boolean; limit: number; lang: string },
  deps: FeedDeps,
  enabled: (module: string) => boolean = () => true,
): Promise<FeedResult> {
  const kinds = CATEGORY_KINDS[p.category].filter((k) => k === 'news' || !SOURCE[k].module || enabled(SOURCE[k].module!));
  const single = CATEGORY_KINDS[p.category].length === 1;

  // Siaran yang sedang mengudara disematkan di atas halaman pertama (kategori all & live); tidak ikut keyset.
  let pinned: FeedItem[] = [];
  const degraded: FeedKind[] = [];
  if (p.first && kinds.includes('live')) {
    pinned = await deps.source('live', '/internal/feed/pinned').catch((e) => {
      if (single) throw e;
      degraded.push('live');
      return [];
    });
    pinned = pinned.slice(0, Math.min(FEED_LIMIT.pinnedMax, Math.max(0, p.limit - 1)));
  }
  const budget = p.limit - pinned.length;

  const pages: Partial<Record<FeedKind, FeedItem[]>> = {};
  await Promise.all(
    kinds.map(async (k) => {
      const before = p.cursor[k] ?? null;
      const q = { limit: budget + 1, before };
      try {
        if (k === 'news') pages[k] = await withTimeout(deps.news(q, p.lang));
        else {
          const qs = new URLSearchParams({ limit: String(q.limit), ...(before ? { before: before[0], before_id: before[1] } : {}) });
          pages[k] = await withTimeout(deps.source(k, `/internal/feed?${qs}`));
        }
      } catch (e) {
        if (single) throw e;
        degraded.push(k);
      }
    }),
  );

  const m = mergeFeed(pages, budget, !single);
  const nextPos = { ...p.cursor, ...m.advance };
  // Jenis yang gagal: kursor lamanya dipertahankan → halaman berikutnya mencoba lagi dari titik yang sama.
  const next = m.hasMore ? encodeFeedCursor(nextPos) : null;
  return { data: [...pinned, ...m.items], next_cursor: next, ...(degraded.length ? { degraded: degraded.sort() } : {}) };
}

export async function feedRoutes(app: FastifyInstance, { db, log }: ServiceContext) {
  const cache = new Map<string, { exp: number; body: FeedResult }>();
  const inflight = new Map<string, Promise<FeedResult>>();

  const deps: FeedDeps = {
    news: (q, lang) => feedNews(db, q, lang),
    source: async (kind, path) => (await callService<{ data: FeedItem[] }>('platform', SOURCE[kind as Exclude<FeedKind, 'news'>].svc, path)).data ?? [],
  };

  app.get('/v1/feed', async (req, reply) => {
    const parsed = query.safeParse(req.query);
    if (!parsed.success) throw badRequest('Parameter feed tidak valid: category (all|playlists|events|live|podcasts|news), limit 1–50, cursor');
    const cursor = decodeFeedCursor(parsed.data.cursor);
    if (!cursor) throw badRequest('cursor tidak valid');
    const lang = reqLocale(req);
    const ttl = settings.num('feed.cache_seconds');
    // Keluaran identik untuk semua peminta (tanpa personalisasi) → aman di-cache bersama & oleh CDN.
    const key = `${parsed.data.category}|${parsed.data.limit}|${parsed.data.cursor ?? ''}|${lang}`;

    reply.header('vary', 'accept-language').header('cache-control', ttl > 0 ? `public, max-age=${Math.min(ttl, 30)}` : 'no-store');
    const hit = ttl > 0 ? cache.get(key) : undefined;
    if (hit && hit.exp > Date.now()) return hit.body;

    // Permintaan identik yang bersamaan berbagi satu perhitungan (cegah badai ke 4 service).
    let job = inflight.get(key);
    if (!job) {
      job = buildFeed(
        { category: parsed.data.category, cursor, first: !parsed.data.cursor, limit: parsed.data.limit, lang },
        deps,
        (m) => settings.bool(m),
      ).finally(() => inflight.delete(key));
      inflight.set(key, job);
    }
    let body: FeedResult;
    try {
      body = await job;
    } catch (e) {
      log.warn({ category: parsed.data.category, err: (e as Error).message }, 'feed: sumber gagal');
      throw e;
    }
    if (body.degraded) reply.header('cache-control', 'no-store');
    else if (ttl > 0) {
      if (cache.size >= CACHE_MAX_ENTRIES) {
        for (const [k, v] of cache) if (v.exp <= Date.now()) cache.delete(k);
        if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!); // tertua
      }
      cache.set(key, { exp: Date.now() + ttl * 1000, body });
    }
    return body;
  });
}
