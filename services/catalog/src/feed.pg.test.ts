// Sumber feed podcast (Postgres ASLI, RAVE_PG_TEST_URL): episode tayang dari acara aktif kind PODCAST saja.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@rave/service-kit';
import { asService, authAs, pgTestHarness } from '@rave/service-kit/testing';
import { feedRoutes } from './feed.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('catalog: sumber feed podcast (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const ids: Record<string, string> = {};
  const show = async (key: string, kind = 'PODCAST', status = 'ACTIVE') => {
    const id = (ids[key] = uuidv7());
    await h.q(`INSERT INTO shows (id, kind, title, publisher, category, status, cover_url) VALUES ($1,$2,$3,'Penerbit','Musik',$4,'/v1/catalog/media/s.jpg')`, [id, kind, `Acara ${key}`, status]);
  };
  const ep = async (key: string, showKey: string, published: string, status = 'PUBLISHED', premium = false) => {
    const id = (ids[key] = uuidv7());
    await h.q(`INSERT INTO episodes (id, show_id, title, duration_ms, published_at, status, is_premium) VALUES ($1,$2,$3,60000,$4,$5,$6)`, [id, ids[showKey], `Ep ${key}`, published, status, premium]);
  };
  beforeAll(async () => {
    h = await pgTestHarness('fd_cat', new URL('../migrations/', import.meta.url), (a, ctx) => feedRoutes(a, ctx as any));
    await show('pod');
    await show('fic', 'FICTION');
    await show('hid', 'PODCAST', 'HIDDEN');
    await ep('e1', 'pod', '2026-12-01T00:00:00Z');
    await ep('e2', 'pod', '2026-12-03T00:00:00Z', 'PUBLISHED', true);
    await ep('draft', 'pod', '2026-12-04T00:00:00Z', 'DRAFT');
    await ep('pending', 'pod', '2026-12-04T00:00:00Z', 'PENDING');
    await ep('fiction', 'fic', '2026-12-05T00:00:00Z');
    await ep('hidden', 'hid', '2026-12-05T00:00:00Z');
    await ep('future', 'pod', '2999-01-01T00:00:00Z');
  }, 60_000);
  afterAll(() => h?.close());
  const get = async (qs = '', headers?: Record<string, string>) => h.app.inject({ method: 'GET', url: `/internal/feed${qs}`, headers: headers ?? (await asService()) });

  it('hanya episode PODCAST tayang & acara aktif; terbaru dulu; meta show/episode', async () => {
    const { data } = (await get()).json();
    expect(data.map((d: any) => d.target.id)).toEqual([ids.e2, ids.e1]);
    expect(data[0]).toMatchObject({ kind: 'podcast', title: 'Ep e2', subtitle: 'Acara pod', image_url: '/v1/catalog/media/s.jpg', target: { type: 'episode' },
      meta: { show: { id: ids.pod, title: 'Acara pod' }, episode: { is_premium: true, duration_ms: 60000 } } });
  });
  it('keyset: before/before_id melanjutkan tepat setelah item terakhir', async () => {
    const first = (await get('?limit=1')).json().data[0];
    const next = (await get(`?limit=5&before=${first.occurred_at}&before_id=${first.target.id}`)).json().data;
    expect(next.map((d: any) => d.target.id)).toEqual([ids.e1]);
  });
  it('akses: 401 / 403 / 400', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed' })).statusCode).toBe(401);
    expect((await get('', await authAs({ sub: uuidv7() }))).statusCode).toBe(403);
    expect((await get('?limit=999')).statusCode).toBe(400);
  });
});
