// Integrasi storage lewat route nyata (Postgres asli, RAVE_PG_TEST_URL): validasi, rahasia, meta penerapan, uji probe.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { integrationRoutes } from './integrations.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('platform: integrasi storage (Postgres asli)', () => {
  const schema = `st_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof testApp>>;
  let sa: Record<string, string>;
  let admin: Record<string, string>;
  let srv: http.Server;
  let endpoint = '';
  let denyPut = false;
  const objs = new Map<string, Buffer>();

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const key = (req.url ?? '').split('?')[0]!;
      if (req.method === 'PUT') {
        if (denyPut) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        const parts: Buffer[] = [];
        req.on('data', (c) => parts.push(c));
        return void req.on('end', () => (objs.set(key, Buffer.concat(parts)), res.writeHead(200).end()));
      }
      const o = objs.get(key);
      if (req.method === 'DELETE') return void (objs.delete(key), res.writeHead(204).end());
      if (!o) return void res.writeHead(404).end();
      if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.length }).end();
      res.writeHead(200, { 'content-length': o.length }).end(o);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    endpoint = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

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
    app = await testApp((x) => integrationRoutes(x, { db } as any));
    sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
    admin = await authAs({ sub: '0190a000-0000-7000-8000-000000000002', roles: ['admin'] });
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
    await new Promise((r) => srv.close(r));
  });

  const put = (body: unknown, h = sa) => app.inject({ method: 'PUT', url: '/v1/admin/platform/integrations/storage', headers: h, payload: body as any });
  const s3 = (over: Record<string, unknown> = {}) => ({
    provider: 's3',
    config: { S3_ENDPOINT: endpoint, S3_BUCKET: 'rave-media', S3_ACCESS_KEY_ID: 'AKIATEST', S3_REGION: 'auto', ...(over.config as object) },
    secrets: { S3_SECRET_ACCESS_KEY: 'super-secret-value-1234567890', ...(over.secrets as object) },
    reason: 'uji integrasi storage',
    ...Object.fromEntries(Object.entries(over).filter(([k]) => !['config', 'secrets'].includes(k))),
  });

  it('migrasi mengizinkan kind storage; GET daftar memuat storage + meta, tanpa baris = env', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations', headers: sa });
    expect(r.statusCode).toBe(200);
    const st = JSON.parse(r.body).data.find((d: any) => d.kind === 'storage');
    expect(st).toMatchObject({ source: 'env', provider: null });
    expect(st.storage).toMatchObject({ applies: 'after_restart', services: ['catalog', 'finance'], configured_driver: 'local', active: { catalog: null, finance: null } });
  });

  it('tanpa hak: bukan superadmin → 403; tanpa login → 401', async () => {
    expect((await put(s3(), admin)).statusCode).toBe(403);
    expect((await put(s3(), {})).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/admin/platform/integrations/storage/test', headers: admin })).statusCode).toBe(403);
  });

  it('validasi: alasan wajib, field wajib, TTL di luar rentang, http di produksi tak berlaku di dev', async () => {
    expect((await put({ ...s3(), reason: 'x' })).statusCode).toBe(400);
    const noSecret = await put({ ...s3(), secrets: {} });
    expect(noSecret.statusCode).toBe(400);
    expect(noSecret.body).toContain('S3_SECRET_ACCESS_KEY');
    expect((await put(s3({ config: { S3_PRESIGN_TTL_S: '10' } }))).statusCode).toBe(400);
    expect((await put(s3({ config: { S3_BUCKET: 'BAD BUCKET' } }))).statusCode).toBe(400);
    expect((await put({ ...s3(), provider: 'gcs' })).statusCode).toBe(400);
  });

  it('simpan s3: rahasia termasking, meta transition local_to_s3 + checklist, riwayat & audit tanpa rahasia', async () => {
    const r = await put(s3());
    expect(r.statusCode).toBe(200);
    const j = JSON.parse(r.body);
    expect(JSON.stringify(j)).not.toContain('super-secret-value-1234567890');
    expect(j).toMatchObject({ kind: 'storage', source: 'dashboard', provider: 's3', secrets: { S3_SECRET_ACCESS_KEY: '••••7890' } });
    expect(j.storage).toMatchObject({ pending_restart: null, configured_driver: 's3', transition: 'local_to_s3' });
    expect(j.storage.checklist.map((c: any) => c.id)).toEqual(expect.arrayContaining(['migrate', 'restart']));
    const h = await pool.query(`SELECT changed, reason FROM integration_history WHERE kind='storage'`);
    expect(h.rows).toHaveLength(1);
    expect(JSON.stringify(h.rows)).not.toContain('super-secret');
    const raw = await pool.query(`SELECT secrets_enc FROM integrations WHERE kind='storage'`);
    expect(raw.rows[0].secrets_enc).not.toContain('super-secret');
  });

  it('simpan ulang tanpa menyebut secret → dipertahankan (hanya config berubah, tanpa transisi)', async () => {
    const r = await put({ ...s3({ config: { S3_REGION: 'ap-southeast-3' } }), secrets: {} });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).storage.transition).toBeNull();
    expect(JSON.parse(r.body).secrets.S3_SECRET_ACCESS_KEY).toBe('••••7890');
  });

  it('uji probe berhasil → langkah put/head/get/delete/presign', async () => {
    denyPut = false;
    const r = await app.inject({ method: 'POST', url: '/v1/admin/platform/integrations/storage/test', headers: sa, payload: {} });
    expect(r.statusCode).toBe(200);
    const j = JSON.parse(r.body);
    expect(j).toMatchObject({ ok: true, failed_step: null });
    expect(j.steps.map((s: any) => s.step)).toEqual(['put', 'head', 'get', 'delete', 'presign']);
    const last = await pool.query(`SELECT last_test_ok FROM integrations WHERE kind='storage'`);
    expect(last.rows[0].last_test_ok).toBe(true);
  });

  it('uji probe gagal → langkah gagal + pesan ID/EN tanpa secret/host', async () => {
    denyPut = true;
    const r = await app.inject({ method: 'POST', url: '/v1/admin/platform/integrations/storage/test', headers: sa, payload: {} });
    const j = JSON.parse(r.body);
    expect(j).toMatchObject({ ok: false, failed_step: 'put' });
    expect(j.message).toMatch(/PUT/);
    expect(j.message_en).toMatch(/denied/);
    expect(r.body).not.toMatch(/super-secret|AKIATEST|127\.0\.0\.1/);
    denyPut = false;
  });

  it('s3 → local: transisi + checklist hydrate; DELETE (kembali ke env) wajib alasan', async () => {
    const r = await put({ provider: 'local', config: {}, secrets: {}, reason: 'kembali ke disk' });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).storage).toMatchObject({ transition: 's3_to_local', configured_driver: 'local' });
    expect(JSON.parse(r.body).storage.checklist.map((c: any) => c.id)).toContain('hydrate');
    expect((await app.inject({ method: 'DELETE', url: '/v1/admin/platform/integrations/storage', headers: sa, payload: {} })).statusCode).toBe(400);
    const d = await app.inject({ method: 'DELETE', url: '/v1/admin/platform/integrations/storage', headers: sa, payload: { reason: 'reset ke env' } });
    expect(d.statusCode).toBe(200);
    expect(JSON.parse(d.body)).toMatchObject({ source: 'env' });
  });

  it('uji tanpa konfigurasi tersimpan → 400', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/admin/platform/integrations/storage/test', headers: sa, payload: {} });
    expect(r.statusCode).toBe(400);
  });
});
