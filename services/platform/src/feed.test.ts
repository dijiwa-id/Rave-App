import { describe, expect, it } from 'vitest';
import { decodeFeedCursor, type FeedItem, type FeedKind } from '@rave/domain/feed';
import { buildFeed, type FeedDeps } from './feed.js';

let n = 0;
const mk = (kind: FeedKind, minAgo: number, extra: Partial<FeedItem> = {}): FeedItem => {
  const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  return { id: `${kind}:${id}`, kind, occurred_at: new Date(1_800_000_000_000 - minAgo * 60_000).toISOString().replace('Z', '000Z'), title: `${kind} ${n}`, subtitle: null, image_url: null,
    target: { type: kind === 'playlist' ? 'playlist' : kind === 'event' ? 'event' : kind === 'live' ? 'stream' : kind === 'podcast' ? 'episode' : 'article', id }, meta: {}, ...extra };
};
const seed = (kind: FeedKind, count: number, step = 10) => Array.from({ length: count }, (_, i) => mk(kind, i * step));

/** Sumber tiruan yang menghormati keyset before/before_id + limit seperti service asli. */
function fakeSources(data: Partial<Record<FeedKind, FeedItem[]>>, fail: FeedKind[] = [], pinned: FeedItem[] = []): FeedDeps & { calls: string[] } {
  const calls: string[] = [];
  const page = (kind: FeedKind, q: { limit: number; before: [string, string] | null }) => {
    if (fail.includes(kind)) throw new Error(`${kind} down`);
    const all = data[kind] ?? [];
    const from = q.before ? all.findIndex((i) => i.occurred_at === q.before![0] && i.target.id === q.before![1]) + 1 : 0;
    return all.slice(from, from + q.limit);
  };
  return {
    calls,
    news: async (q) => (calls.push('news'), page('news', q)),
    source: async (kind, path) => {
      calls.push(path);
      if (path.startsWith('/internal/feed/pinned')) {
        if (fail.includes('live')) throw new Error('live down');
        return pinned;
      }
      const u = new URL('http://x' + path);
      const b = u.searchParams.get('before');
      return page(kind, { limit: Number(u.searchParams.get('limit')), before: b ? [b, u.searchParams.get('before_id')!] : null });
    },
  };
}
const base = { category: 'all' as const, cursor: {}, first: true, limit: 20, lang: 'id' };

describe('buildFeed', () => {
  it('kategori tunggal hanya memanggil sumbernya dan tidak menyentuh yang lain', async () => {
    const d = fakeSources({ playlist: seed('playlist', 30), news: seed('news', 3) });
    const r = await buildFeed({ ...base, category: 'news' }, d);
    expect(d.calls).toEqual(['news']);
    expect(r.data.every((i) => i.kind === 'news')).toBe(true);
    expect(r.next_cursor).toBeNull();
  });
  it('all: campuran adil — playlist melimpah tidak membanjiri (≤40%)', async () => {
    const d = fakeSources({ playlist: seed('playlist', 100, 1), event: seed('event', 10, 30), news: seed('news', 10, 45), podcast: seed('podcast', 10, 20) });
    const r = await buildFeed(base, d);
    expect(r.data).toHaveLength(20);
    expect(r.data.filter((i) => i.kind === 'playlist').length).toBeLessThanOrEqual(8);
    for (const k of ['event', 'news', 'podcast'] as const) expect(r.data.some((i) => i.kind === k)).toBe(true);
  });
  it('all: paging penuh via kursor — semua item muncul tepat sekali', async () => {
    const data = { playlist: seed('playlist', 37, 3), event: seed('event', 9, 17), news: seed('news', 5, 60), podcast: seed('podcast', 11, 23), live: seed('live', 4, 200) };
    const d = fakeSources(data);
    const seen: string[] = [];
    let cursor = {} as ReturnType<typeof decodeFeedCursor>;
    let first = true;
    for (let i = 0; i < 20; i++) {
      const r = await buildFeed({ ...base, limit: 12, cursor: cursor!, first }, d);
      seen.push(...r.data.map((x) => x.id));
      first = false;
      if (!r.next_cursor) break;
      cursor = decodeFeedCursor(r.next_cursor);
      expect(cursor).not.toBeNull();
    }
    const all = Object.values(data).flat().map((x) => x.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual(all.sort());
  });
  it('live yang mengudara disematkan di atas halaman pertama saja & dihitung dalam limit', async () => {
    const live = mk('live', 0, { pinned: true, meta: { is_live: true, viewers: 5 } });
    const d = fakeSources({ playlist: seed('playlist', 30) }, [], [live]);
    const r1 = await buildFeed({ ...base, limit: 10 }, d);
    expect(r1.data[0]).toBe(live);
    expect(r1.data).toHaveLength(10);
    const r2 = await buildFeed({ ...base, limit: 10, first: false, cursor: decodeFeedCursor(r1.next_cursor)! }, d);
    expect(r2.data.some((i) => i.pinned)).toBe(false);
    expect(d.calls.filter((c) => c.includes('pinned'))).toHaveLength(1);
  });
  it('limit 1 tidak menyisakan ruang sematan (tetap ≤ limit)', async () => {
    const d = fakeSources({ playlist: seed('playlist', 3) }, [], [mk('live', 0), mk('live', 1)]);
    expect((await buildFeed({ ...base, limit: 1 }, d)).data).toHaveLength(1);
  });
  it('all: satu sumber gagal → sisanya tetap tampil, `degraded` terisi, kursornya tidak maju', async () => {
    const d = fakeSources({ playlist: seed('playlist', 5), event: seed('event', 5) }, ['event']);
    const r = await buildFeed({ ...base, limit: 3 }, d);
    expect(r.degraded).toEqual(['event']);
    expect(r.data.every((i) => i.kind === 'playlist')).toBe(true);
    expect(Object.keys(decodeFeedCursor(r.next_cursor)!)).toEqual(['playlist']);
  });
  it('kategori tunggal gagal → galat dilempar (bukan feed kosong palsu)', async () => {
    await expect(buildFeed({ ...base, category: 'events' }, fakeSources({}, ['event']))).rejects.toThrow('event down');
  });
  it('modul dimatikan Super Admin → jenis itu tidak dipanggil', async () => {
    const d = fakeSources({ playlist: seed('playlist', 3), event: seed('event', 3), podcast: seed('podcast', 3), live: seed('live', 3) });
    const r = await buildFeed(base, d, (m) => m === 'modules.podcasts');
    expect(r.data.some((i) => i.kind === 'event' || i.kind === 'live')).toBe(false);
    expect(r.data.some((i) => i.kind === 'podcast')).toBe(true);
    expect(d.calls.some((c) => c.includes('ticketing'))).toBe(false);
  });
});
