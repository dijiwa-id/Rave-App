// Kapasitas bucket S3 (Postgres asli, RAVE_PG_TEST_URL): job hitung, snapshot, tren, kontrak overview, pemicu manual.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, settings, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { integrationRoutes } from './integrations.js';
import { manualGate, measureNow, resetManualCooldown, s3Overview, savedTarget } from './s3-usage.js';
import { sample, storageRoutes } from './storage.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

const xml = (keys: [string, number][]) =>
  `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map(([k, s]) => `<Contents><Key>${k}</Key><Size>${s}</Size></Contents>`).join('')}</ListBucketResult>`;

describe.skipIf(!PG_URL)('platform: kapasitas bucket S3 (Postgres asli)', () => {
  const schema = `s3u_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  let sa: Record<string, string>;
  let admin: Record<string, string>;
  let srv: http.Server;
  let endpoint = '';
  let listMode: 'ok' | 'denied' | 'broken' = 'ok';
  let listCalls = 0;
  let objects: [string, number][] = [['uploads/a.wav', 1000], ['uploads/b.wav', 2000], ['invoices/i.pdf', 500], ['incoming/x', 10]];

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      if (req.method === 'GET' && new URL(req.url!, 'http://x').searchParams.get('list-type') === '2') {
        listCalls++;
        if (listMode === 'denied') return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        if (listMode === 'broken') return void res.writeHead(500).end('<Error><Code>InternalError</Code></Error>');
        return void res.writeHead(200).end(xml(objects));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    endpoint = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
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
    app = await testApp(async (x) => {
      await integrationRoutes(x, { db } as any);
      await storageRoutes(x, { db } as any);
    });
    sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
    admin = await authAs({ sub: '0190a000-0000-7000-8000-000000000002', roles: ['admin'] });
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
    await new Promise((r) => srv.close(r));
  });
  beforeEach(() => {
    listMode = 'ok';
    listCalls = 0;
    settings.apply({ 'storage.s3_quota_gb': 0, 'storage.s3_warn_pct': 80 });
  });

  const host = () => new URL(endpoint).host;
  const saveS3 = async () =>
    (await app.inject({ method: 'PUT', url: '/v1/admin/platform/integrations/storage', headers: sa, payload: { provider: 's3', config: { S3_ENDPOINT: endpoint, S3_BUCKET: 'rave-media', S3_ACCESS_KEY_ID: 'AKIATEST', S3_REGION: 'auto' }, secrets: { S3_SECRET_ACCESS_KEY: 'super-secret-value-1234567890' }, reason: 'uji kapasitas' } })).statusCode;
  const refresh = (h = sa) => app.inject({ method: 'POST', url: '/v1/admin/platform/storage/s3/usage/refresh', headers: h, payload: {} });

  it('driver local: tanpa target, tanpa snapshot, refresh → 409', async () => {
    expect(await savedTarget({})).toBeNull();
    expect(await measureNow(db)).toEqual({ ran: false });
    expect(await s3Overview(db, { saved: null, active: [null, null] })).toEqual([]);
    expect((await refresh()).statusCode).toBe(409);
    expect(await s3Overview(db, { active: [null, null] })).toEqual([]);
  });

  it('tanpa hak: admin biasa → 403, tanpa login → 401', async () => {
    expect((await refresh(admin)).statusCode).toBe(403);
    expect((await refresh({})).statusCode).toBe(401);
  });

  it('hitung sukses: snapshot tersimpan, overview memuat by_prefix & kuota, tanpa secret', async () => {
    expect(await saveS3()).toBe(200);
    expect(await s3Overview(db, { active: [null, null] })).toMatchObject([{ status: 'never', measured_at: null, used_bytes: 0, objects: 0, used_pct: null, quota_bytes: null }]);
    expect(await measureNow(db)).toEqual({ ran: true, status: 'ok' });
    settings.apply({ 'storage.s3_quota_gb': 1, 'storage.s3_warn_pct': 80 });
    const [s] = await s3Overview(db, {
      active: [
        { service: 'catalog', driver: 's3', source: 'dashboard', bucket: 'rave-media', endpoint_host: host(), started_at: null },
        { service: 'finance', driver: 's3', source: 'dashboard', bucket: 'rave-media', endpoint_host: host(), started_at: null },
      ],
    });
    expect(Object.keys(s!).sort()).toEqual(['bucket', 'by_prefix', 'duration_ms', 'endpoint_host', 'last_ok_at', 'measured_at', 'objects', 'over_warn', 'partial', 'quota_bytes', 'services', 'status', 'used_bytes', 'used_pct', 'warn_pct']);
    expect(s).toMatchObject({ bucket: 'rave-media', endpoint_host: host(), services: ['catalog', 'finance'], used_bytes: 3510, objects: 4, quota_bytes: 1024 ** 3, used_pct: 0, warn_pct: 80, over_warn: false, status: 'ok', partial: false });
    expect(s!.by_prefix.find((p) => p.prefix === 'uploads/')).toEqual({ prefix: 'uploads/', bytes: 3000, objects: 2 });
    expect(s!.by_prefix.map((p) => p.prefix)).toEqual(['uploads/', 'incoming/', 'invoices/', '_rave-probe/', 'other']);
    expect(typeof s!.duration_ms).toBe('number');
    expect(JSON.stringify(s)).not.toMatch(/super-secret|AKIATEST/);
  });

  it('ambang: used_pct dihitung dari kuota saat dibaca; over_warn bila melewati', async () => {
    objects = [['uploads/big', 900 * 1024 * 1024]];
    await measureNow(db);
    settings.apply({ 'storage.s3_quota_gb': 1, 'storage.s3_warn_pct': 80 });
    const [s] = await s3Overview(db, { active: [] });
    expect(s).toMatchObject({ used_pct: 87.9, over_warn: true });
    settings.apply({ 'storage.s3_quota_gb': 0 });
    expect((await s3Overview(db, { active: [] }))[0]).toMatchObject({ quota_bytes: null, used_pct: null, over_warn: false });
  });

  it('ListBucket ditolak (403): status list_denied, angka sukses terakhir dipertahankan, pesan aman', async () => {
    listMode = 'denied';
    expect(await measureNow(db)).toEqual({ ran: true, status: 'list_denied' });
    const [s] = await s3Overview(db, { active: [] });
    expect(s).toMatchObject({ status: 'list_denied', objects: 1 });
    expect(s!.error).toMatch(/List/);
    expect(s!.last_ok_at).not.toBeNull();
    expect(JSON.stringify(s)).not.toContain('AccessDenied');
  });

  it('galat vendor (5xx): status error dengan pesan ID aman', async () => {
    listMode = 'broken';
    expect(await measureNow(db)).toEqual({ ran: true, status: 'error' });
    const [s] = await s3Overview(db, { active: [] });
    expect(s!.status).toBe('error');
    expect(s!.error).toMatch(/vendor membalas status 500/);
    expect(JSON.stringify(s)).not.toContain(endpoint);
  });

  it('tren: sample() menyimpan s3_used_bytes dari snapshot sukses terakhir', async () => {
    listMode = 'ok';
    objects = [['uploads/a', 4242]];
    await measureNow(db);
    await pool.query(`DELETE FROM storage_samples`);
    await sample(db);
    const r = await pool.query(`SELECT s3_used_bytes FROM storage_samples`);
    expect(Number(r.rows[0].s3_used_bytes)).toBe(4242);
  });

  it('pemicu manual: 202 + audit; berikutnya dalam jeda → 429 dengan Retry-After; tidak memicu List ganda', async () => {
    await pool.query(`UPDATE s3_usage_snapshots SET measured_at = now() - interval '10 minutes'`);
    resetManualCooldown();
    expect((await manualGate(db)).ok).toBe(true);
    const before = listCalls;
    const r = await refresh();
    expect(r.statusCode).toBe(202);
    expect(JSON.parse(r.body)).toEqual({ started: true });
    for (let i = 0; i < 50 && listCalls === before; i++) await new Promise((x) => setTimeout(x, 20));
    expect(listCalls).toBe(before + 1);
    await new Promise((x) => setTimeout(x, 150));
    const again = await refresh();
    expect(again.statusCode).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(listCalls).toBe(before + 1);
    const a = await pool.query(`SELECT action FROM audit_logs WHERE action = 'storage.s3.usage.refresh'`);
    expect(a.rows).toHaveLength(1);
  });
});
