// Riwayat integrasi dengan Postgres ASLI (RAVE_PG_TEST_URL): filter `kind=` & `limit=` lewat route nyata.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { integrationRoutes } from './integrations.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('platform: GET integrations/history (Postgres asli)', () => {
  const schema = `ih_${process.pid}_${Date.now()}`;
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
    for (const [k, r] of [['email', 'a'], ['social', 'b'], ['email', 'c'], ['whatsapp', 'd']] as const) {
      await pool.query(`INSERT INTO integration_history (kind, provider, changed, reason, actor_name) VALUES ($1,'x','{provider}',$2,'qa')`, [k, r]);
    }
    app = await testApp((x) => integrationRoutes(x, { db } as any));
    sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  const rows = async (qs: string) => {
    const r = await app.inject({ method: 'GET', url: `/v1/admin/platform/integrations/history${qs}`, headers: sa });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    return JSON.parse(r.body).data as { kind: string; reason: string }[];
  };
  it('tanpa filter → semua; kind= menyaring; limit= membatasi', async () => {
    expect(await rows('')).toHaveLength(4);
    expect((await rows('?kind=email')).map((x) => x.kind)).toEqual(['email', 'email']);
    expect(await rows('?kind=email&limit=1')).toHaveLength(1);
    expect(await rows('?kind=payment')).toHaveLength(0);
  });
  it('GET daftar lama tetap menyertakan history (kompatibel)', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations?kind=social', headers: sa });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).history).toHaveLength(1);
    expect(r.headers['cache-control']).toBe('private, no-store');
  });
});
