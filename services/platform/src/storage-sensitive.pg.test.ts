// Kartu invoices & contracts di ringkasan storage: hanya statistik; tidak dapat dijelajah/diunduh/dihapus (Postgres asli).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const dir = mkdtempSync(join(tmpdir(), 'rave-contracts-'));
process.env.CONTRACT_DIR = dir;

describe.skipIf(!PG_URL)('platform: storage — kartu invoices & contracts', () => {
  const schema = `sv_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof testApp>>;
  let sa: Record<string, string>;
  let admin: Record<string, string>;
  let st: typeof import('./storage.js');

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
    st = await import('./storage.js');
    app = await testApp((x) => st.storageRoutes(x, { db } as any));
    sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
    admin = await authAs({ sub: '0190a000-0000-7000-8000-000000000002', roles: ['admin'] });
  }, 60_000);
  afterEach(() => {
    vi.unstubAllGlobals();
    st.resetContractStatsCache();
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await app?.close();
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const overview = async () => (await app.inject({ method: 'GET', url: '/v1/admin/platform/storage', headers: sa })).json();

  it('ringkasan memuat invoices (finance tak terjangkau → status unreachable) dan contracts (statistik direktori)', async () => {
    mkdirSync(join(dir, 'k1'), { recursive: true });
    writeFileSync(join(dir, 'k1', 'a.pdf'), Buffer.alloc(100));
    writeFileSync(join(dir, 'b.pdf'), Buffer.alloc(50));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const o = await overview();
    const inv = o.buckets.find((b: any) => b.name === 'invoices');
    const con = o.buckets.find((b: any) => b.name === 'contracts');
    expect(inv).toMatchObject({ browsable: false, status: 'unreachable', files: 0, quota_bytes: null });
    expect(con).toMatchObject({ browsable: false, status: 'ok', files: 2, bytes: 150, quota_bytes: null, driver: 'local' });
    expect(con.latest_at).toBeTruthy();
    expect(JSON.stringify(con)).not.toContain('a.pdf');
    expect(o.buckets.filter((b: any) => b.browsable).map((b: any) => b.name)).toEqual(['uploads', 'backups', 'live', 'branding']);
  });

  it('invoices: statistik finance diteruskan apa adanya (s3 → bucket/prefix)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ driver: 's3', files: 7, bytes: 7000, latest_at: '2026-12-20T00:00:00.000Z', bucket: 'rave', prefix: 'invoices/' }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const inv = (await overview()).buckets.find((b: any) => b.name === 'invoices');
    expect(inv).toMatchObject({ status: 'ok', driver: 's3', files: 7, bytes: 7000, bucket: 'rave', prefix: 'invoices/', browsable: false });
  });

  it('listing, unduh, dan hapus untuk invoices/contracts ditolak 403 (juga bagi admin non-super: 403)', async () => {
    for (const b of ['invoices', 'contracts']) {
      expect((await app.inject({ method: 'GET', url: `/v1/admin/platform/storage/buckets/${b}/files`, headers: sa })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: `/v1/admin/platform/storage/buckets/${b}/files/b.pdf/download`, headers: sa })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: `/v1/admin/platform/storage/buckets/${b}/files/b.pdf`, headers: sa })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: `/v1/admin/platform/storage/buckets/${b}/files`, headers: admin })).statusCode).toBe(403);
    }
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/storage/buckets/nope/files', headers: sa })).statusCode).toBe(404);
  });
});
