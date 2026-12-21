import { describe, expect, it } from 'vitest';
import { decodeFeedCursor, encodeFeedCursor, feedCompare, mergeFeed, type FeedItem, type FeedKind } from './feed';

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const mk = (kind: FeedKind, secAgo: number): FeedItem => {
  const id = uid();
  return {
    id: `${kind}:${id}`, kind, occurred_at: new Date(1_800_000_000_000 - secAgo * 1000).toISOString().replace('Z', '000Z'),
    title: 't', subtitle: null, image_url: null, target: { type: 'playlist', id }, meta: {},
  };
};
const series = (kind: FeedKind, count: number, start = 0, step = 10) => Array.from({ length: count }, (_, i) => mk(kind, start + i * step));

describe('kursor feed', () => {
  it('bolak-balik & menolak kursor rusak', () => {
    const c = { playlist: ['2026-12-21T01:02:03.123456Z', '00000000-0000-4000-8000-000000000001'] as [string, string] };
    expect(decodeFeedCursor(encodeFeedCursor(c)!)).toEqual(c);
    expect(decodeFeedCursor(undefined)).toEqual({});
    for (const bad of ['!!', Buffer.from('{"v":2,"k":{}}').toString('base64url'), Buffer.from('{"v":1,"k":{"x":["a","b"]}}').toString('base64url'),
      Buffer.from('{"v":1,"k":{"news":["2026-12-21","; DROP"]}}').toString('base64url'), 'a'.repeat(2000)])
      expect(decodeFeedCursor(bad)).toBeNull();
  });
  it('kursor kosong → null (halaman terakhir)', () => expect(encodeFeedCursor({})).toBeNull());
});

describe('mergeFeed', () => {
  it('urut waktu menurun, satu jenis tidak lebih dari 40% saat jenis lain ada', () => {
    const r = mergeFeed({ playlist: series('playlist', 21), news: series('news', 21, 5), event: series('event', 21, 7) }, 20, true);
    expect(r.items).toHaveLength(20);
    expect([...r.items].sort(feedCompare)).toEqual(r.items);
    for (const k of ['playlist', 'news', 'event'] as const) expect(r.items.filter((i) => i.kind === k).length).toBeLessThanOrEqual(8);
  });
  it('jenis lain habis → batas dilonggarkan hingga halaman penuh', () => {
    const r = mergeFeed({ playlist: series('playlist', 21), news: series('news', 1) }, 20, true);
    expect(r.items).toHaveLength(20);
    expect(r.items.filter((i) => i.kind === 'news')).toHaveLength(1);
  });
  it('tanpa fair (satu kategori) tidak dibatasi', () => {
    expect(mergeFeed({ playlist: series('playlist', 21) }, 20, true).items).toHaveLength(20);
  });
  it('halaman berurutan lengkap: tak ada yang hilang atau ganda', () => {
    const all = { playlist: series('playlist', 40), news: series('news', 7, 3, 97), event: series('event', 12, 1, 31), podcast: [], live: series('live', 3, 2, 400) };
    const seen: string[] = [];
    const pos: Record<string, number> = {};
    for (let page = 0; page < 20; page++) {
      const view: Partial<Record<FeedKind, FeedItem[]>> = {};
      for (const [k, items] of Object.entries(all)) view[k as FeedKind] = items.slice(pos[k] ?? 0, (pos[k] ?? 0) + 11);
      const r = mergeFeed(view, 10, true);
      for (const i of r.items) seen.push(i.id);
      for (const k of Object.keys(r.advance)) pos[k] = (pos[k] ?? 0) + r.items.filter((i) => i.kind === k).length;
      if (!r.hasMore) break;
    }
    const expected = Object.values(all).flat().map((i) => i.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual(expected.sort());
  });
  it('kosong → hasMore false', () => expect(mergeFeed({ news: [] }, 20, true)).toEqual({ items: [], advance: {}, hasMore: false }));
});
