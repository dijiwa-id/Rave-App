// T4: poster platform (verifikasi catalog), maps_url, jendela penjualan, referensi media. Postgres ASLI (RAVE_PG_TEST_URL).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const cat = vi.hoisted(() => ({ files: {} as Record<string, any>, calls: [] as string[], down: false }));
vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  callService: vi.fn(async (_f: string, _t: string, path: string) => {
    cat.calls.push(path);
    if (cat.down) throw new HttpError(502, 'Bad Gateway', 'catalog tidak terjangkau');
    const name = decodeURIComponent(path.split('/internal/uploads/by-name/')[1]);
    const f = cat.files[name];
    if (!f) throw new HttpError(404, 'Not Found', 'Upload tidak ditemukan');
    return f;
  }),
}));

import { HttpError, migrate, type Db } from '@rave/service-kit';
import { asService, authAs, testApp } from '@rave/service-kit/testing';
import { isMapsUrl, platformPosterName } from './event-fields.js';
import { routes } from './routes.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const id = (n: number) => `0190a000-0000-7000-8000-0000000c${String(n).padStart(4, '0')}`;
const ORG = id(1);
const OTHER_ORG = id(2);
const ME = id(10);
const OTHER_USER = id(11);
const NAME = '0190a000-0000-7000-8000-0000000cabcd.jpg';

describe('validator murni', () => {
  it('maps: host & path diizinkan', () => {
    for (const ok of ['https://www.google.com/maps/place/Aula', 'https://google.com/maps?q=x', 'https://maps.google.com/?q=x', 'https://maps.app.goo.gl/abc123', 'https://goo.gl/maps/abc'])
      expect(isMapsUrl(ok), ok).toBe(true);
    for (const bad of ['http://www.google.com/maps/x', 'https://www.google.com/search?q=maps', 'https://goo.gl/abc', 'https://evil.com/maps', 'https://www.google.com.evil.com/maps', 'https://u:p@www.google.com/maps', 'https://www.google.com:444/maps', 'javascript:alert(1)', 'https://www.google.com/mapsx'])
      expect(isMapsUrl(bad), bad).toBe(false);
  });
  it('poster platform: hanya /v1/catalog/media/<nama> polos', () => {
    expect(platformPosterName(`/v1/catalog/media/${NAME}`)).toBe(NAME);
    for (const bad of ['/v1/catalog/media/../etc/passwd', '/v1/catalog/media/a.jpg?x=1', '/v1/catalog/media/a/b.jpg', '/v1/catalog/media/%2e%2e.jpg', '/v1/catalog/media/', '/v1/other/a.jpg', '/v1/catalog/media/a.jpg#x'])
      expect(platformPosterName(bad), bad).toBeNull();
  });
});

describe.skipIf(!PG_URL)('ticketing: poster, maps_url, jendela penjualan (Postgres asli)', () => {
  const schema = `tef_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(async () => {
    cat.files = { [NAME]: { name: NAME, purpose: 'event', user_id: OTHER_USER, org_id: ORG, completed: true } };
    cat.calls = [];
    cat.down = false;
    await pool.query(`TRUNCATE order_items, tickets, orders, ticket_types, events, outbox CASCADE`);
  });

  const H = () => authAs({ sub: ME, name: 'Promotor', kyc: true, orgs: [{ id: ORG, type: 'PROMOTOR', role: 'OWNER' }] });
  const start = new Date(Date.now() + 30 * 86400_000);
  const body = (o: Record<string, unknown> = {}) => ({
    org_id: ORG, title: 'Konser Uji', description: '', city: 'Bandung', venue_name: 'Aula Barat', venue_address: '',
    starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 3 * 3600_000).toISOString(), ...o,
  });
  const create = async (o: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: '/v1/ticketing/events', headers: await H(), payload: body(o) });
  const patch = async (eid: string, o: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/v1/ticketing/events/${eid}`, headers: await H(), payload: o });
  const POSTER = `/v1/catalog/media/${NAME}`;

  it('poster platform sah: 201, dibaca catalog by-name, tersimpan', async () => {
    const r = await create({ poster_url: POSTER });
    expect(r.statusCode).toBe(201);
    expect(r.json().poster_url).toBe(POSTER);
    expect(cat.calls).toEqual([`/internal/uploads/by-name/${NAME}`]);
  });
  it('maps_url disimpan dalam bentuk kanonik parser; bypass host ditolak', async () => {
    const r = await create({ maps_url: 'https://MAPS.APP.GOO.GL/a\tb' });
    expect(r.statusCode).toBe(201);
    expect(r.json().maps_url).toBe('https://maps.app.goo.gl/ab');
    for (const bad of ['https://google.com.evil/maps', 'https://www.google.com@evil.com/maps', 'https://evil.com\\@google.com/maps', 'https://www.google.com:8443/maps', 'https://www.google.com/mapsx', 'https://www.google.com/maps/../url', 'http://maps.google.com/']) {
      expect((await create({ maps_url: bad })).statusCode, bad).toBe(400);
    }
  });
  it('nama kanonik dari catalog disimpan (unggahan .jpg dipadatkan jadi .webp) agar retensi menunjuk berkas nyata', async () => {
    const WEBP = NAME.replace(/\.jpg$/, '.webp');
    cat.files = { [NAME]: { name: WEBP, purpose: 'event', user_id: OTHER_USER, org_id: ORG, completed: true } };
    const r = await create({ poster_url: POSTER });
    expect(r.statusCode).toBe(201);
    expect(r.json().poster_url).toBe(`/v1/catalog/media/${WEBP}`);
  });
  it('poster https eksternal tetap diterima tanpa memanggil catalog; http/aneh ditolak 400', async () => {
    expect((await create({ poster_url: 'https://cdn.example.com/p.jpg' })).statusCode).toBe(201);
    expect(cat.calls).toEqual([]);
    for (const bad of ['http://cdn.example.com/p.jpg', 'javascript:alert(1)', '/v1/catalog/media/../x.jpg', `${POSTER}?x=1`, '/etc/passwd']) {
      const r = await create({ poster_url: bad });
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().errors[0].path).toBe('poster_url');
    }
    expect(cat.calls).toEqual([]);
  });
  it('poster ditolak 422 + kode: tak ada / belum selesai / purpose salah / org lain', async () => {
    const cases: [string, any, string][] = [
      ['tak ada', undefined, 'POSTER_NOT_FOUND'],
      ['belum selesai', { name: NAME, purpose: 'event', user_id: OTHER_USER, org_id: ORG, completed: false }, 'POSTER_INCOMPLETE'],
      ['purpose salah', { name: NAME, purpose: 'artwork', user_id: ME, org_id: ORG, completed: true }, 'POSTER_WRONG_PURPOSE'],
      ['org & pengguna lain', { name: NAME, purpose: 'event', user_id: OTHER_USER, org_id: OTHER_ORG, completed: true }, 'POSTER_FORBIDDEN'],
    ];
    for (const [label, f, code] of cases) {
      cat.files = f ? { [NAME]: f } : {};
      const r = await create({ poster_url: POSTER });
      expect(r.statusCode, label).toBe(422);
      expect(r.json().code, label).toBe(code);
      expect(r.json().errors[0].path).toBe('poster_url');
    }
    expect((await pool.query(`SELECT count(*)::int AS n FROM events`)).rows[0].n).toBe(0);
  });
  it('poster terikat org: unggahan pengguna sama untuk org lain ditolak; unggahan lama tanpa org_id milik pengguna sama diterima; catalog mati → 502', async () => {
    cat.files = { [NAME]: { name: NAME, purpose: 'event', user_id: ME, org_id: OTHER_ORG, completed: true } };
    const x = await create({ poster_url: POSTER });
    expect(x.statusCode).toBe(422);
    expect(x.json().code).toBe('POSTER_FORBIDDEN');
    cat.files = { [NAME]: { name: NAME, purpose: 'event', user_id: ME, org_id: null, completed: true } };
    expect((await create({ poster_url: POSTER })).statusCode).toBe(201);
    cat.down = true;
    expect((await create({ poster_url: POSTER })).statusCode).toBe(502);
    expect((await pool.query(`SELECT count(*)::int AS n FROM events`)).rows[0].n).toBe(1);
  });
  it('PATCH: poster baru diverifikasi; poster tak berubah tidak memanggil catalog; null menghapus', async () => {
    const eid = (await create({ poster_url: POSTER })).json().id;
    cat.calls = [];
    expect((await patch(eid, { title: 'Judul baru' })).statusCode).toBe(200);
    expect((await patch(eid, { poster_url: POSTER })).statusCode).toBe(200);
    expect(cat.calls).toEqual([]);
    cat.files = {};
    expect((await patch(eid, { poster_url: `/v1/catalog/media/0190a000-0000-7000-8000-0000000cffff.png` })).statusCode).toBe(422);
    const r = await patch(eid, { poster_url: null });
    expect(r.statusCode).toBe(200);
    expect(r.json().poster_url).toBeNull();
  });

  it('GET /internal/media/references: poster platform dari semua status (DRAFT juga), unik, tanpa URL eksternal; wajib service token', async () => {
    await create({ poster_url: POSTER });
    await create({ poster_url: POSTER, title: 'Konser Dua' });
    await create({ poster_url: 'https://cdn.example.com/p.jpg', title: 'Konser Tiga' });
    await pool.query(`UPDATE events SET status = 'CANCELLED' WHERE title = 'Konser Dua'`);
    expect((await app.inject({ method: 'GET', url: '/internal/media/references' })).statusCode).toBe(401);
    const r = await app.inject({ method: 'GET', url: '/internal/media/references', headers: await asService() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ files: [NAME] });
  });

  it('maps_url: tersimpan, tampil di detail publik & list; kosong → null; host buruk 400; PATCH', async () => {
    const r = await create({ maps_url: ' https://maps.app.goo.gl/abc123 ' });
    expect(r.statusCode).toBe(201);
    expect(r.json().maps_url).toBe('https://maps.app.goo.gl/abc123');
    const eid = r.json().id;
    await app.inject({ method: 'POST', url: `/v1/ticketing/events/${eid}/publish`, headers: await H() }); // tanpa kategori → 422, tetap DRAFT
    await pool.query(`UPDATE events SET status = 'PUBLISHED' WHERE id = $1`, [eid]);
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${eid}` })).json().maps_url).toBe('https://maps.app.goo.gl/abc123');
    expect((await app.inject({ method: 'GET', url: '/v1/ticketing/events' })).json().data[0].maps_url).toBe('https://maps.app.goo.gl/abc123');
    expect((await patch(eid, { maps_url: '' })).json().maps_url).toBeNull();
    expect((await patch(eid, { maps_url: 'https://www.google.com/maps/place/X' })).json().maps_url).toBe('https://www.google.com/maps/place/X');
    expect((await create({ maps_url: '' })).json().maps_url).toBeNull();
    expect((await create({})).json().maps_url).toBeNull();
    for (const bad of ['http://maps.google.com/?q=x', 'https://evil.com/maps', 'https://www.google.com/search?q=x', 'https://maps.google.com/' + 'a'.repeat(500)]) {
      const x = await create({ maps_url: bad });
      expect(x.statusCode, bad).toBe(400);
      expect(x.json().errors[0].path).toBe('maps_url');
    }
    expect((await patch(eid, { maps_url: 'https://evil.com/maps' })).statusCode).toBe(400);
  });

  it('jendela penjualan: berakhir setelah starts_at → 422 dengan path; sama dengan starts_at boleh', async () => {
    const after = new Date(start.getTime() + 60_000).toISOString();
    const tt = (o: Record<string, unknown>) => ({ name: 'Reguler', price: 50000, quota: 10, max_per_account: 4, ...o });
    const r = await create({ ticket_types: [tt({}), tt({ name: 'Presale', sale_ends_at: after })] });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('SALE_AFTER_EVENT_START');
    expect(r.json().errors).toEqual([{ path: 'ticket_types.1.sale_ends_at', message: expect.any(String) }]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM events`)).rows[0].n).toBe(0);
    const ok = await create({ ticket_types: [tt({ sale_ends_at: start.toISOString() })] });
    expect(ok.statusCode).toBe(201);
    const eid = ok.json().id;
    // PATCH ganti kategori
    expect((await patch(eid, { ticket_types: [tt({ sale_ends_at: after })] })).statusCode).toBe(422);
    // PATCH memajukan starts_at (DRAFT) melewati sale_ends_at kategori lama → 422
    const earlier = new Date(start.getTime() - 3600_000);
    const m = await patch(eid, { starts_at: earlier.toISOString(), ends_at: new Date(earlier.getTime() + 3600_000).toISOString() });
    expect(m.statusCode).toBe(422);
    expect(m.json().errors[0].path).toBe('ticket_types.0.sale_ends_at');
    // Event PUBLISHED boleh dijadwal ulang (kategori tidak bisa diubah lagi → tidak diblok)
    await pool.query(`UPDATE events SET status = 'PUBLISHED' WHERE id = $1`, [eid]);
    expect((await patch(eid, { starts_at: earlier.toISOString(), ends_at: new Date(earlier.getTime() + 3600_000).toISOString() })).statusCode).toBe(200);
  });
});
