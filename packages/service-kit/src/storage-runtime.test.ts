import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildS3Store, describeStorageError, ObjectStore, ObjectStoreError, probeObjectStore, resolveObjectStore, storageStartPolicy } from './object-storage.js';

const S3ENV = { STORAGE_DRIVER: 's3', S3_ENDPOINT: 'https://env.example.id', S3_BUCKET: 'env-bkt', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' };
const dash = { provider: 's3', config: { S3_ENDPOINT: 'https://dash.example.id', S3_BUCKET: 'dash-bkt', S3_ACCESS_KEY_ID: 'k', S3_REGION: 'ap-southeast-3', S3_PATH_STYLE: '0' }, secrets: { S3_SECRET_ACCESS_KEY: 'topsecret' } };

describe('resolveObjectStore (driver ditentukan sekali saat start)', () => {
  it('dasbor menang atas env', async () => {
    const r = await resolveObjectStore({ service: 't', env: { ...S3ENV }, fetchConfig: async () => dash });
    expect(r).toMatchObject({ driver: 's3', source: 'dashboard', bucket: 'dash-bkt', endpoint_host: 'dash.example.id', region: 'ap-southeast-3', path_style: false });
    expect(JSON.stringify({ ...r, store: undefined })).not.toContain('topsecret');
  });
  it('dasbor local → tanpa bucket meski env s3', async () => {
    const r = await resolveObjectStore({ service: 't', env: { ...S3ENV }, fetchConfig: async () => ({ provider: 'local', config: {}, secrets: {} }) });
    expect(r).toMatchObject({ driver: 'local', source: 'dashboard', store: null });
  });
  it('belum diatur di dasbor → env (tanpa peringatan)', async () => {
    const warn = vi.fn();
    const r = await resolveObjectStore({ service: 't', env: { ...S3ENV }, fetchConfig: async () => null, warn });
    expect(r).toMatchObject({ driver: 's3', source: 'env', bucket: 'env-bkt' });
    expect(r.fallback_reason).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect((await resolveObjectStore({ service: 't', env: {}, fetchConfig: async () => null })).driver).toBe('local');
  });
  it('platform tak terjangkau → mencoba ulang lalu env + peringatan, TIDAK gagal start', async () => {
    const warn = vi.fn();
    const sleep = vi.fn(async () => {});
    const fetchConfig = vi.fn(async () => {
      throw new Error('down');
    });
    const r = await resolveObjectStore({ service: 'catalog', env: { ...S3ENV }, fetchConfig, attempts: 3, sleep, warn });
    expect(fetchConfig).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ driver: 's3', source: 'env', fallback_reason: 'platform_unreachable' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('platform tidak terjangkau'));
    expect(warn.mock.calls[0]![0]).not.toContain('topsecret');
  });
  it('platform pulih di percobaan kedua → memakai dasbor', async () => {
    let n = 0;
    const r = await resolveObjectStore({ service: 't', env: {}, attempts: 3, sleep: async () => {}, fetchConfig: async () => (++n < 2 ? Promise.reject(new Error('x')) : dash) });
    expect(r).toMatchObject({ source: 'dashboard', driver: 's3' });
  });
  it('konfigurasi dasbor rusak → lempar (gagal-tertutup), env rusak juga', async () => {
    await expect(resolveObjectStore({ service: 't', env: {}, fetchConfig: async () => ({ provider: 's3', config: {}, secrets: {} }) })).rejects.toThrow(/S3_ENDPOINT/);
    await expect(resolveObjectStore({ service: 't', env: { STORAGE_DRIVER: 's3' }, fetchConfig: async () => null })).rejects.toThrow(/S3_ENDPOINT/);
  });
  it('produksi: dasbor dengan http ditolak', async () => {
    await expect(resolveObjectStore({ service: 't', env: { NODE_ENV: 'production' }, fetchConfig: async () => ({ ...dash, config: { ...dash.config, S3_ENDPOINT: 'http://x.example.id' } }) })).rejects.toThrow(/https/);
  });
});

describe('platform tak terjangkau saat start: dev vs produksi vs darurat', () => {
  const down = async () => {
    throw new Error('down');
  };
  const prodEnv = { ...S3ENV, NODE_ENV: 'production' };
  it('dev: fallback env + peringatan (sudah diuji di atas); kebijakan 6x', () => {
    expect(storageStartPolicy({ NODE_ENV: 'development' })).toMatchObject({ attempts: 6 });
  });
  it('produksi: retry ±60 dtk dengan backoff, lalu GAGAL START dengan pesan jelas (tidak fallback)', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const pol = storageStartPolicy({ NODE_ENV: 'production' });
    const total = pol.delaysMs.slice(0, pol.attempts - 1).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(55_000);
    expect(total).toBeLessThanOrEqual(65_000);
    const warn = vi.fn();
    await expect(resolveObjectStore({ service: 'catalog', env: prodEnv, fetchConfig: down, ...pol, sleep, warn })).rejects.toThrow(/fallback ke env dilarang di produksi.*STORAGE_ALLOW_ENV_FALLBACK=1/);
    expect(sleep).toHaveBeenCalledTimes(pol.attempts - 1);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual(pol.delaysMs.slice(0, pol.attempts - 1));
    expect(warn).not.toHaveBeenCalled();
  });
  it('produksi + STORAGE_ALLOW_ENV_FALLBACK=1: fallback env, peringatan keras, fallback_reason terisi', async () => {
    const warn = vi.fn();
    const r = await resolveObjectStore({ service: 'finance', env: { ...prodEnv, STORAGE_ALLOW_ENV_FALLBACK: '1' }, fetchConfig: down, attempts: 2, sleep: async () => {}, warn });
    expect(r).toMatchObject({ driver: 's3', source: 'env', fallback_reason: 'platform_unreachable' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PERINGATAN KERAS'));
  });
  it('produksi: platform sehat tetapi belum diatur → env tanpa galat; pulih di tengah retry → dasbor', async () => {
    expect((await resolveObjectStore({ service: 't', env: prodEnv, fetchConfig: async () => null })).source).toBe('env');
    let n = 0;
    const r = await resolveObjectStore({ service: 't', env: { NODE_ENV: 'production' }, attempts: 3, sleep: async () => {}, fetchConfig: async () => (++n < 3 ? Promise.reject(new Error('x')) : dash) });
    expect(r.source).toBe('dashboard');
  });
  it('uji (VITEST): satu percobaan', () => expect(storageStartPolicy({ VITEST: 'true' }).attempts).toBe(1));
});

describe('probeObjectStore terhadap server S3 tiruan', () => {
  const objs = new Map<string, Buffer>();
  let mode: 'ok' | 'put403' | 'sig' | 'nobucket' | 'head403' | 'get-differs' = 'ok';
  const seen: string[] = [];
  let srv: http.Server;
  let port: number;
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const key = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bkt\//, ''));
      seen.push(`${req.method} ${key}`);
      if (mode === 'sig') return void res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code><Message>secret-host.example key AKIA</Message></Error>');
      if (mode === 'nobucket') return void res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>');
      if (req.method === 'PUT') {
        if (mode === 'put403') return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        const parts: Buffer[] = [];
        req.on('data', (c) => parts.push(c));
        req.on('end', () => {
          objs.set(key, Buffer.concat(parts));
          res.writeHead(200).end();
        });
        return;
      }
      const o = objs.get(key);
      if (req.method === 'DELETE') {
        objs.delete(key);
        return void res.writeHead(204).end();
      }
      if (mode === 'head403' && req.method === 'HEAD') return void res.writeHead(403).end();
      if (!o) return void res.writeHead(404).end();
      if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.length }).end();
      const body = mode === 'get-differs' ? Buffer.alloc(o.length, 'x') : o;
      res.writeHead(200, { 'content-length': body.length }).end(body);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => srv.close(r)));
  const mk = () => new ObjectStore({ endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'bkt', accessKeyId: 'AKIAX', secretAccessKey: 'SECRETX', requestTimeoutMs: 3000 });
  const reset = (m: typeof mode) => {
    mode = m;
    seen.length = 0;
    objs.clear();
  };

  it('semua langkah lolos; objek uji di _rave-probe/ dan terhapus', async () => {
    reset('ok');
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: true, failed_step: null });
    expect(r.steps.map((s) => s.step)).toEqual(['put', 'head', 'get', 'delete', 'presign']);
    expect(seen.every((s) => s.split(' ')[1]!.startsWith('_rave-probe/'))).toBe(true);
    expect(seen.map((s) => s.split(' ')[0])).toEqual(['PUT', 'HEAD', 'GET', 'DELETE']);
    expect(objs.size).toBe(0);
  });
  it('PUT 403 → gagal di put, berhenti di situ, pesan ID/EN tanpa rahasia', async () => {
    reset('put403');
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'put' });
    expect(r.steps).toHaveLength(1);
    expect(r.message).toMatch(/PUT/);
    expect(r.message_en).toMatch(/denied/);
    expect(JSON.stringify(r)).not.toMatch(/SECRETX|AKIAX|127\.0\.0\.1/);
  });
  it('SignatureDoesNotMatch → petunjuk secret/region, isi XML mentah tidak bocor', async () => {
    reset('sig');
    const r = await probeObjectStore(mk());
    expect(r.failed_step).toBe('put');
    expect(r.message).toMatch(/secret key atau region/);
    expect(JSON.stringify(r)).not.toMatch(/secret-host|AKIA/);
  });
  it('NoSuchBucket → petunjuk bucket', async () => {
    reset('nobucket');
    expect((await probeObjectStore(mk())).message).toMatch(/bucket tidak ditemukan/);
  });
  it('HEAD 403 setelah PUT sukses → gagal di head dan objek uji dibersihkan', async () => {
    reset('head403');
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'head' });
    expect(objs.size).toBe(0);
  });
  it('isi GET berbeda → gagal di get', async () => {
    reset('get-differs');
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'get' });
    expect(objs.size).toBe(0);
  });
  it('endpoint mati → galat jaringan, tanpa host', async () => {
    const tmp = http.createServer();
    await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', r));
    const dead = (tmp.address() as AddressInfo).port;
    await new Promise((r) => tmp.close(r));
    const s = new ObjectStore({ endpoint: `http://127.0.0.1:${dead}`, region: 'auto', bucket: 'bkt', accessKeyId: 'a', secretAccessKey: 's', requestTimeoutMs: 2000 });
    const r = await probeObjectStore(s);
    expect(r).toMatchObject({ ok: false, failed_step: 'put' });
    expect(r.message).toMatch(/koneksi ditolak/);
    expect(JSON.stringify(r)).not.toContain('127.0.0.1');
  });
});

describe('describeStorageError & buildS3Store', () => {
  it('status 5xx generik', () => expect(describeStorageError(new ObjectStoreError('PUT: 503 SlowDown', 503))[1]).toMatch(/503/));
  it('requestTimeoutMs diteruskan; presign TTL dijepit 60-3600', () => {
    const get = (k: string) => ({ S3_ENDPOINT: 'https://x.id', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's', S3_PRESIGN_TTL_S: '99999' })[k];
    expect(buildS3Store(get, true, 5000).presignTtlS).toBe(3600);
  });
});
