/**
 * Feed aktivitas RAVE (GET /v1/feed): bentuk item seragam, kursor per-kategori, dan penggabungan "adil".
 * Murni (tanpa I/O) agar teruji; dipakai service sumber (bentuk item) dan platform (agregator).
 */

export const FEED_KINDS = ['playlist', 'event', 'live', 'podcast', 'news'] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

export const FEED_CATEGORIES = ['all', 'playlists', 'events', 'live', 'podcasts', 'news'] as const;
export type FeedCategory = (typeof FEED_CATEGORIES)[number];

export const CATEGORY_KINDS: Record<FeedCategory, readonly FeedKind[]> = {
  all: FEED_KINDS,
  playlists: ['playlist'],
  events: ['event'],
  live: ['live'],
  podcasts: ['podcast'],
  news: ['news'],
};

export const FEED_LIMIT = { default: 20, max: 50, pinnedMax: 3, fairShare: 0.4 } as const;

export interface FeedItem {
  /** `<kind>:<id sumber>` — stabil, unik. */
  id: string;
  kind: FeedKind;
  /** ISO-8601 UTC dengan presisi mikrodetik (string dari Postgres agar kursor keyset tidak kehilangan presisi). */
  occurred_at: string;
  title: string;
  subtitle: string | null;
  image_url: string | null;
  actor?: { id: string; name: string; avatar_url: string | null };
  target: { type: 'playlist' | 'event' | 'stream' | 'episode' | 'article'; id: string; slug?: string };
  meta: Record<string, unknown>;
  /** Hanya siaran yang sedang mengudara di halaman pertama. */
  pinned?: boolean;
}

/** Posisi keyset satu sumber: item terakhir yang sudah dikonsumsi. */
export type FeedPos = [occurredAt: string, id: string];
export type FeedCursor = Partial<Record<FeedKind, FeedPos>>;

/** Format waktu keyset di SQL (presisi µs): to_char(col AT TIME ZONE 'UTC', FEED_TS_FMT). */
export const FEED_TS_FMT = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isFeedTs = (s: unknown): s is string => typeof s === 'string' && TS_RE.test(s);

export function encodeFeedCursor(c: FeedCursor): string | null {
  return Object.keys(c).length ? Buffer.from(JSON.stringify({ v: 1, k: c })).toString('base64url') : null;
}

/** Kursor tak valid → `null` (pemanggil menjawab 400). Kursor kosong/undefined → `{}`. */
export function decodeFeedCursor(raw: string | undefined | null): FeedCursor | null {
  if (!raw) return {};
  if (raw.length > 1500) return null;
  try {
    const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!o || o.v !== 1 || typeof o.k !== 'object' || o.k === null) return null;
    const out: FeedCursor = {};
    for (const [k, v] of Object.entries(o.k as Record<string, unknown>)) {
      if (!(FEED_KINDS as readonly string[]).includes(k)) return null;
      if (!Array.isArray(v) || v.length !== 2 || !isFeedTs(v[0]) || typeof v[1] !== 'string' || !ID_RE.test(v[1])) return null;
      out[k as FeedKind] = [v[0], v[1].toLowerCase()];
    }
    return out;
  } catch {
    return null;
  }
}

/** Urutan menurun: waktu lalu id (sama dengan ORDER BY di semua sumber). */
export const feedCompare = (a: FeedItem, b: FeedItem) =>
  a.occurred_at < b.occurred_at ? 1 : a.occurred_at > b.occurred_at ? -1 : a.target.id < b.target.id ? 1 : a.target.id > b.target.id ? -1 : 0;

/**
 * Gabungkan halaman per sumber (masing-masing ≤ limit+1 item terurut menurun) menjadi satu halaman.
 *
 * Strategi "adil" (kategori `all`): urut waktu menurun, tetapi satu jenis dibatasi ≤ ceil(limit × 40%) per halaman selama masih
 * ada jenis lain yang punya item; bila halaman belum penuh (jenis lain habis/sedikit) batas dilonggarkan. Item yang
 * tidak terpakai TIDAK maju kursornya → muncul di halaman berikutnya (tak ada yang hilang/ganda). Kursor per jenis
 * = item terakhir jenis itu yang dikonsumsi, jadi tiap jenis berjalan keyset sendiri.
 */
export function mergeFeed(pages: Partial<Record<FeedKind, FeedItem[]>>, limit: number, fair: boolean): { items: FeedItem[]; advance: FeedCursor; hasMore: boolean } {
  const queues = (Object.entries(pages) as [FeedKind, FeedItem[]][]).map(([kind, items]) => ({ kind, items, taken: 0 }));
  const cap = fair && queues.length > 1 ? Math.ceil(limit * FEED_LIMIT.fairShare) : limit;
  const out: FeedItem[] = [];
  const next = (relaxed: boolean) => {
    let best: (typeof queues)[number] | null = null;
    for (const q of queues) {
      if (q.taken >= q.items.length) continue;
      if (!relaxed && q.taken >= cap) continue;
      if (!best || feedCompare(q.items[q.taken], best.items[best.taken]) < 0) best = q;
    }
    return best;
  };
  for (const relaxed of [false, true]) {
    for (let q = next(relaxed); q && out.length < limit; q = next(relaxed)) out.push(q.items[q.taken++]);
  }
  out.sort(feedCompare);
  const advance: FeedCursor = {};
  let hasMore = false;
  for (const q of queues) {
    if (q.taken > 0) {
      const last = q.items[q.taken - 1];
      advance[q.kind] = [last.occurred_at, last.target.id];
    }
    if (q.taken < q.items.length) hasMore = true;
  }
  return { items: out, advance, hasMore };
}

/** Query internal `/internal/feed` tiap sumber: `limit` (1–51) + keyset `before`/`before_id`. Tak valid → null (400). */
export function parseFeedQuery(q: Record<string, unknown>): { limit: number; before: FeedPos | null } | null {
  const limit = q.limit === undefined ? FEED_LIMIT.default + 1 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > FEED_LIMIT.max + 1) return null;
  if (q.before === undefined && q.before_id === undefined) return { limit, before: null };
  if (!isFeedTs(q.before) || typeof q.before_id !== 'string' || !ID_RE.test(q.before_id)) return null;
  return { limit, before: [q.before, q.before_id.toLowerCase()] };
}
