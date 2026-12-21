// Sumber feed event (Postgres ASLI, RAVE_PG_TEST_URL): hanya PUBLISHED & belum berakhir, keyset stabil, hanya service.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@rave/service-kit';
import { asService, authAs, pgTestHarness } from '@rave/service-kit/testing';
import { feedRoutes } from './feed.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('ticketing: sumber feed (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const ids: Record<string, string> = {};
  const ev = async (key: string, o: { status?: string; published?: string | null; startsIn?: string; endsIn?: string } = {}) => {
    const id = (ids[key] = uuidv7());
    await h.q(
      `INSERT INTO events (id, slug, org_id, title, city, venue_name, starts_at, ends_at, status, created_by, published_at)
       VALUES ($1,$2,$3,$4,'Bandung','Venue X', now() + $5::interval, now() + $6::interval, $7, $3, $8::timestamptz)`,
      [id, `slug-${key}`, uuidv7(), `Event ${key}`, o.startsIn ?? '2 days', o.endsIn ?? '2 days 3 hours', o.status ?? 'PUBLISHED', o.published === undefined ? '2026-12-01T10:00:00.123456Z' : o.published],
    );
    return id;
  };
  beforeAll(async () => {
    h = await pgTestHarness('fd_tix', new URL('../migrations/', import.meta.url), (a, ctx) => feedRoutes(a, ctx as any));
    await ev('a', { published: '2026-12-01T10:00:00.123456Z' });
    await ev('b', { published: '2026-12-01T10:00:00.123456Z' }); // waktu sama dengan a → pemisah id
    await ev('c', { published: '2026-12-02T10:00:00Z' });
    await ev('draft', { status: 'DRAFT', published: null });
    await ev('cancelled', { status: 'CANCELLED' });
    await ev('done', { status: 'COMPLETED', startsIn: '-3 days', endsIn: '-2 days' });
    await ev('past', { startsIn: '-3 days', endsIn: '-2 days' }); // PUBLISHED tapi sudah berakhir
  }, 60_000);
  afterAll(() => h?.close());

  const get = async (qs = '') => (await h.app.inject({ method: 'GET', url: `/internal/feed${qs}`, headers: await asService() })).json() as { data: any[] };

  it('hanya event terbit & belum berakhir; bentuk item seragam', async () => {
    const { data } = await get();
    expect(data.map((d) => d.target.slug).sort()).toEqual(['slug-a', 'slug-b', 'slug-c']);
    const c = data.find((d) => d.target.slug === 'slug-c');
    expect(c).toMatchObject({ id: `event:${ids.c}`, kind: 'event', title: 'Event c', subtitle: 'Venue X', target: { type: 'event', id: ids.c, slug: 'slug-c' }, meta: { city: 'Bandung', min_price: null } });
    expect(c.occurred_at).toBe('2026-12-02T10:00:00.000000Z');
    expect(data[0].target.slug).toBe('slug-c');
  });
  it('keyset: halaman berurutan lengkap tanpa ganda walau waktu terbit sama (presisi µs)', async () => {
    const seen: string[] = [];
    let before = '';
    for (let i = 0; i < 5; i++) {
      const { data } = await get(`?limit=1${before}`);
      if (!data.length) break;
      seen.push(data[0].target.slug);
      before = `&before=${data[0].occurred_at}&before_id=${data[0].target.id}`;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });
  it('input tak valid 400; tanpa token 401; pengguna biasa 403', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed?limit=0', headers: await asService() })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed?before=2026-12-01', headers: await asService() })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed' })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed', headers: await authAs({ sub: uuidv7() }) })).statusCode).toBe(403);
  });
});
