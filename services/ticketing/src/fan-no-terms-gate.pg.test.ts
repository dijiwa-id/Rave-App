// Order tiket fan tidak lagi digerbang S&K umum (#115 D). Postgres ASLI (RAVE_PG_TEST_URL).
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, settings, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const EV = '0190a000-0000-7000-8000-0000000f1001';
const TT = '0190a000-0000-7000-8000-0000000f1002';
const U = '0190a000-0000-7000-8000-0000000f1011';

describe.skipIf(!PG_URL)('ticketing: fan tidak digerbang S&K (Postgres asli)', () => {
  const schema = `tg_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 3, options: `-c search_path=${schema},public` });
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
    const start = new Date(Date.now() + 7 * 86400_000);
    await pool.query(
      `INSERT INTO events (id, slug, org_id, title, city, venue_name, starts_at, ends_at, status, created_by) VALUES ($1,'uji-sk-guard',$2,'Uji','Bandung','Aula',$3,$4,'PUBLISHED',$2)`,
      [EV, U, start, new Date(start.getTime() + 3 * 3600_000)],
    );
    await pool.query(`INSERT INTO ticket_types (id, event_id, name, price, quota, max_per_account) VALUES ($1,$2,'Gratis',0,10,4)`, [TT, EV]);
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const order = async (key: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/ticketing/orders',
      headers: { ...(await authAs({ sub: U, name: 'Raka' })), 'idempotency-key': key },
      payload: { event_id: EV, items: [{ ticket_type_id: TT, quantity: 1 }] },
    });
  afterEach(() => {
    vi.unstubAllGlobals();
    settings.apply({ 'legal.terms_version': '' });
  });

  // Keputusan pemilik 2026-12-20 (#115 D): gerbang S&K umum untuk aksi berbayar fan DIHAPUS (pengguna lama cukup pemberitahuan).
  it('legal.terms_version terisi & pengguna belum setuju → order tiket tetap 201, tanpa memanggil iam', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    const f = vi.fn(async () => { throw new Error('tidak boleh memanggil iam'); });
    vi.stubGlobal('fetch', f);
    const r = await order('g-1');
    expect(r.statusCode).toBe(201);
    expect(r.json().code).not.toBe('TERMS_NOT_ACCEPTED');
    expect(f).not.toHaveBeenCalled();
  });

  it('legal.escrow_terms_version terisi tidak memengaruhi tiket fan', async () => {
    settings.apply({ 'legal.escrow_terms_version': 'E1' });
    try {
      expect((await order('g-2')).statusCode).toBe(201);
    } finally {
      settings.apply({ 'legal.escrow_terms_version': '' });
    }
  });
});
