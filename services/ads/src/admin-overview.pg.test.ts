// Ringkasan iklan dengan Postgres ASLI (RAVE_PG_TEST_URL): peninjau non-Super Admin (OPS) membaca nilai
// pengaturan grup `ads` dari `policy.settings` — /v1/admin/platform/settings khusus Super Admin (dulu 403 di tab Kebijakan).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { adminRoutes } from './admin.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('ads: GET /v1/admin/ads/overview → policy.settings (Postgres asli)', () => {
  const schema = `ado_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof testApp>>;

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
    settings.apply({ 'ads.skip_after_seconds': 7 });
    app = await testApp((a) => adminRoutes(a, { db, name: 'ads' } as unknown as ServiceContext));
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  const get = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/v1/admin/ads/overview?days=7', headers });

  it('OPS (peninjau) → 200; policy.settings hanya kunci ads.* dengan nilai terkini', async () => {
    const ops = await authAs({ sub: '0190a000-0000-7000-8000-0000000000a1', roles: ['admin'], admin_role: 'OPS' });
    const r = await get(ops);
    expect(r.statusCode).toBe(200);
    const s = JSON.parse(r.body).policy.settings as Record<string, unknown>;
    expect(s['ads.skip_after_seconds']).toBe(7);
    expect(Object.keys(s).length).toBeGreaterThan(5);
    expect(Object.keys(s).every((k) => k.startsWith('ads.'))).toBe(true);
  });
  it('fan biasa tetap ditolak', async () => {
    const fan = await authAs({ sub: '0190a000-0000-7000-8000-0000000000a2' });
    expect((await get(fan)).statusCode).toBe(403);
  });
});
