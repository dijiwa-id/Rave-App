import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { measureBucketUsage, ObjectStore, ObjectStoreError, parseListPage } from './object-storage.js';
import { metricSet, installObservability, resetCustomMetrics } from './metrics.js';
import Fastify from 'fastify';

const xml = (keys: [string, number][], o: { truncated?: boolean; token?: string } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bkt</Name><KeyCount>${keys.length}</KeyCount><EncodingType>url</EncodingType><IsTruncated>${o.truncated ? 'true' : 'false'}</IsTruncated>${o.token ? `<NextContinuationToken>${o.token}</NextContinuationToken>` : ''}${keys.map(([k, s]) => `<Contents><Key>${k}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;x&quot;</ETag><Size>${s}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')}</ListBucketResult>`;

describe('parseListPage', () => {
  it('kunci di-decode (url + entitas XML), ukuran, token tanpa menelan entitas', () => {
    const p = parseListPage(xml([['uploads/a%20b+c.wav', 10], ['invoices/x%26y.pdf', 5]], { truncated: true, token: 'ab&amp;cd==' }));
    expect(p.objects).toEqual([{ key: 'uploads/a b c.wav', size: 10 }, { key: 'invoices/x&y.pdf', size: 5 }]);
    expect(p.isTruncated).toBe(true);
    expect(p.nextToken).toBe('ab&cd==');
  });
  it('bucket kosong dan non-truncated', () => {
    expect(parseListPage(xml([]))).toEqual({ objects: [], isTruncated: false, nextToken: undefined });
  });
  it('respons yang bukan ListBucketResult → galat', () => {
    expect(() => parseListPage('<html>proxy</html>')).toThrow(ObjectStoreError);
  });
  it('kunci tidak valid ber-encoding rusak tidak melempar', () => {
    expect(parseListPage(xml([['a%E0%A4%A', 1]])).objects[0]!.key).toBe('a%E0%A4%A');
  });
});

describe('listObjects / measureBucketUsage (server S3 tiruan)', () => {
  let srv: http.Server;
  let base = '';
  const log: { path: string; query: URLSearchParams; auth: string }[] = [];
  let mode: 'pages' | 'denied' | 'loop' | 'huge' | 'endless' = 'pages';
  const all: [string, number][] = [
    ['uploads/a.wav', 100], ['uploads/b.wav', 200], ['incoming/c.wav', 50], ['invoices/2026/i1.pdf', 7], ['_rave-probe/p.txt', 1], ['random.bin', 3], ['uploadsX/zzz', 9],
  ];
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      log.push({ path: u.pathname, query: u.searchParams, auth: String(req.headers.authorization) });
      if (mode === 'denied') return void res.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>secret-host</Message></Error>');
      if (mode === 'loop') return void res.writeHead(200).end(xml([['uploads/a', 1]], { truncated: true, token: 'same' }));
      if (mode === 'huge') return void res.writeHead(200).end(Buffer.alloc(9 * 1024 * 1024, 'a'));
      if (mode === 'endless') return void res.writeHead(200).end(xml([['uploads/a', 1]], { truncated: true, token: `t${log.length}` }));
      const start = Number(u.searchParams.get('continuation-token')?.replace('t', '') ?? 0);
      const per = Number(u.searchParams.get('max-keys'));
      const slice = all.slice(start, start + 3);
      const next = start + 3;
      res.writeHead(200).end(xml(slice, { truncated: next < all.length, token: next < all.length ? `t${next}` : undefined }));
      void per;
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => srv.close(r)));
  const store = () => new ObjectStore({ endpoint: base, region: 'auto', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK', requestTimeoutMs: 3000 });

  it('paginasi lewat continuation token; query & tanda tangan terkirim', async () => {
    mode = 'pages';
    log.length = 0;
    const seen: string[] = [];
    for await (const pg of store().listObjects({ prefix: 'x/' })) seen.push(...pg.map((o) => o.key));
    expect(seen).toHaveLength(all.length);
    expect(log).toHaveLength(3);
    expect(log[0]!.path).toBe('/bkt/');
    expect(log[0]!.query.get('list-type')).toBe('2');
    expect(log[0]!.query.get('prefix')).toBe('x/');
    expect(log[0]!.query.get('continuation-token')).toBeNull();
    expect(log[1]!.query.get('continuation-token')).toBe('t3');
    expect(log[0]!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it('akumulasi per prefiks (uploads/ tidak menangkap uploadsX/) dan total', async () => {
    mode = 'pages';
    const u = await measureBucketUsage(store());
    expect(u).toMatchObject({ objects: 7, bytes: 370, pages: 3, partial: false });
    const by = Object.fromEntries(u.by_prefix.map((p) => [p.prefix, [p.objects, p.bytes]]));
    expect(by).toEqual({ 'uploads/': [2, 300], 'incoming/': [1, 50], 'invoices/': [1, 7], '_rave-probe/': [1, 1], other: [2, 12] });
  });

  it('batas halaman → hasil sebagian (partial), bukan galat', async () => {
    mode = 'endless';
    const u = await measureBucketUsage(store(), { maxPages: 4 });
    expect(u).toMatchObject({ pages: 4, objects: 4, partial: true });
  });

  it('batas waktu → partial', async () => {
    mode = 'endless';
    let t = 0;
    const u = await measureBucketUsage(store(), { maxMs: 100, now: () => (t += 60) });
    expect(u.partial).toBe(true);
  });

  it('403 → ObjectStoreError 403 tanpa isi respons mentah', async () => {
    mode = 'denied';
    const e = await measureBucketUsage(store()).catch((x) => x);
    expect(e).toBeInstanceOf(ObjectStoreError);
    expect(e.status).toBe(403);
    expect(e.message).toContain('AccessDenied');
    expect(e.message).not.toContain('secret-host');
  });

  it('IsTruncated tanpa token / token berulang → gagal-tertutup (tidak loop tanpa akhir)', async () => {
    mode = 'loop';
    log.length = 0;
    await expect(measureBucketUsage(store())).rejects.toThrow(/continuation token/);
    expect(log.length).toBeLessThanOrEqual(2);
  });

  it('badan respons melebihi batas → galat', async () => {
    mode = 'huge';
    await expect(measureBucketUsage(store())).rejects.toThrow(/terlalu besar/);
  });
});

describe('metricSet (gauge kustom)', () => {
  it('muncul di /metrics, nilai terakhir menang, null menghapus', async () => {
    const app = Fastify();
    installObservability(app, { service: 'platform', metricsEnabled: true, metricsToken: 't', nodeEnv: 'test' });
    metricSet('rave_s3_used_pct', 'h', { bucket: 'b' }, 12.5);
    metricSet('rave_s3_used_pct', 'h', { bucket: 'b' }, 81);
    const get = async () => (await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer t' } })).body;
    expect(await get()).toContain('rave_s3_used_pct{service="platform",bucket="b"} 81');
    metricSet('rave_s3_used_pct', 'h', { bucket: 'b' }, null);
    expect(await get()).not.toContain('rave_s3_used_pct{');
    await app.close();
    resetCustomMetrics();
  });
});
