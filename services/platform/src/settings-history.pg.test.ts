// Riwayat pengaturan dengan Postgres ASLI (RAVE_PG_TEST_URL): filter `keys=` / `key=` lewat route nyata, SQL `ANY($1::text[])`.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETTINGS } from '@rave/domain/settings';
import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { settingsRoutes } from './settings.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('platform: GET settings/history (Postgres asli)', () => {
  const schema = `sh_${process.pid}_${Date.now()}`;
  const [a, b, c] = [SETTINGS[0]!.key, SETTINGS[1]!.key, SETTINGS[2]!.key];
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof testApp>>;
  let sa: Record<string, string>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    const db = {
      pool, schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const cl = await pool.connect();
        try { await cl.query('BEGIN'); const out = await fn(cl); await cl.query('COMMIT'); return out; }
        catch (e) { await cl.query('ROLLBACK'); throw e; }
        finally { cl.release(); }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    for (const [k, r] of [[a, 'ra'], [b, 'rb'], [c, 'rc'], [a, 'ra2']] as const) {
      await pool.query(`INSERT INTO settings_history (key, old_value, new_value, reason, by_name) VALUES ($1, '1', '2', $2, 'qa')`, [k, r]);
    }
    app = await testApp((x) => settingsRoutes(x, { db } as any));
    sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  const get = async (qs: string, headers = sa) => app.inject({ method: 'GET', url: `/v1/admin/platform/settings/history${qs}`, headers });
  const keysOf = (r: { body: string }) => (JSON.parse(r.body).data as { key: string }[]).map((x) => x.key);

  it('tanpa filter → semua baris', async () => {
    expect(keysOf(await get(''))).toHaveLength(4);
  });
  it('keys= hanya mengembalikan kunci yang diminta', async () => {
    const r = await get(`?keys=${a},${b}`);
    expect(r.statusCode).toBe(200);
    expect(new Set(keysOf(r))).toEqual(new Set([a, b]));
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(keysOf(r)).toHaveLength(3);
  });
  it('key= lama tetap kompatibel; limit dihormati', async () => {
    expect(keysOf(await get(`?key=${c}`))).toEqual([c]);
    expect(keysOf(await get(`?keys=${a}&limit=1`))).toEqual([a]);
  });
  it('kunci tak dikenal → 400; bukan Super Admin → 403; tanpa token → 401', async () => {
    expect((await get('?keys=nope.nope')).statusCode).toBe(400);
    const fan = await authAs({ sub: '0190a000-0000-7000-8000-000000000002' });
    expect((await get(`?keys=${a}`, fan)).statusCode).toBe(403);
    expect((await get(`?keys=${a}`, {})).statusCode).toBe(401);
  });
});
