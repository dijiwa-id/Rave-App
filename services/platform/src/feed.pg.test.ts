// Sumber feed berita + route /v1/feed (Postgres ASLI, RAVE_PG_TEST_URL): hanya berita tayang, bahasa, validasi, cache publik.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@rave/service-kit';
import { pgTestHarness } from '@rave/service-kit/testing';
import { feedNews, feedRoutes } from './feed.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('platform: feed berita & route (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const ids: Record<string, string> = {};
  const art = async (key: string, o: { status?: string; published?: string | null } = {}) => {
    const id = (ids[key] = uuidv7());
    const status = o.status ?? 'published';
    await h.q(
      `INSERT INTO news_articles (id, slug, category, status, image_url, content, published_at, author) VALUES ($1,$2,'Produk',$3,'/v1/catalog/media/n.jpg',$4::jsonb,$5,'Tim RAVE')`,
      [id, `slug-${key}`, status, JSON.stringify({ id: { title: `Judul ${key}`, excerpt: 'Ringkas', image_alt: 'x', body: [{ p: 'isi' }] }, en: { title: `Title ${key}`, excerpt: 'Short', image_alt: 'x', body: [{ p: 'body' }] } }),
        o.published === undefined ? '2026-12-01T00:00:00Z' : o.published],
    );
  };
  beforeAll(async () => {
    h = await pgTestHarness('fd_plat', new URL('../migrations/', import.meta.url), (a, ctx) => feedRoutes(a, ctx as any));
    await art('a', { published: '2026-12-01T00:00:00Z' });
    await art('b', { published: '2026-12-02T00:00:00Z' });
    await art('draft', { status: 'draft', published: null });
    await art('archived', { status: 'archived', published: '2026-12-03T00:00:00Z' });
    await art('scheduled', { published: '2999-01-01T00:00:00Z' });
  }, 60_000);
  afterAll(() => h?.close());

  it('hanya berita terbit (draf, arsip, terjadwal masa depan tidak), terbaru dulu, dilokalkan', async () => {
    const id = await feedNews(h.db, { limit: 10, before: null }, 'id');
    expect(id.map((i) => i.target.slug)).toEqual(['slug-b', 'slug-a']);
    expect(id[0]).toMatchObject({ kind: 'news', title: 'Judul b', subtitle: 'Ringkas', image_url: '/v1/catalog/media/n.jpg', target: { type: 'article', slug: 'slug-b' }, meta: { category: 'Produk' } });
    expect((await feedNews(h.db, { limit: 10, before: null }, 'en'))[0].title).toBe('Title b');
  });
  it('GET /v1/feed?category=news: publik tanpa login, kursor halaman, cache-control publik', async () => {
    const r1 = await h.app.inject({ method: 'GET', url: '/v1/feed?category=news&limit=1' });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['cache-control']).toMatch(/public, max-age=\d+/);
    expect(r1.headers.vary).toContain('accept-language');
    const b1 = r1.json();
    expect(b1.data.map((d: any) => d.target.slug)).toEqual(['slug-b']);
    expect(b1.next_cursor).toBeTruthy();
    const b2 = (await h.app.inject({ method: 'GET', url: `/v1/feed?category=news&limit=1&cursor=${b1.next_cursor}` })).json();
    expect(b2.data.map((d: any) => d.target.slug)).toEqual(['slug-a']);
    expect(b2.next_cursor).toBeNull();
  });
  it('parameter tak valid → 400', async () => {
    for (const qs of ['category=musik', 'limit=0', 'limit=51', 'limit=abc', 'cursor=@@@', 'cursor=' + 'a'.repeat(1600)])
      expect((await h.app.inject({ method: 'GET', url: `/v1/feed?${qs}` })).statusCode, qs).toBe(400);
  });
});
