import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guardedLookup } from './egress.js';
import { buildS3Store, ObjectStore, probeObjectStore } from './object-storage.js';

/** Regresi keamanan adaptor S3 (Refs #38): pagar egress endpoint dasbor, badan respons terbatas, objek probe selalu dibersihkan. */

const cfg = (endpoint: string) => (k: string) => ({ S3_ENDPOINT: endpoint, S3_BUCKET: 'bkt', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' })[k];

describe('buildS3Store guardEgress: endpoint IP literal (tidak melewati lookup saat connect)', () => {
  it('IP privat/metadata/loopback ditolak dengan code EPRIVATEADDR', () => {
    for (const ep of ['https://127.0.0.1', 'https://169.254.169.254', 'https://10.0.0.5:9000', 'https://[::1]', 'https://[::ffff:169.254.169.254]', 'https://[64:ff9b::a9fe:a9fe]'])
      expect(() => buildS3Store(cfg(ep), true, 1000, { guardEgress: true }), ep).toThrow(expect.objectContaining({ code: 'EPRIVATEADDR' }));
  });
  it('IP publik & nama host diterima (nama dicek saat connect oleh guardedLookup)', () => {
    expect(() => buildS3Store(cfg('https://8.8.8.8'), true, 1000, { guardEgress: true })).not.toThrow();
    expect(() => buildS3Store(cfg('https://s3.example.id'), true, 1000, { guardEgress: true })).not.toThrow();
  });
  it('tanpa guardEgress (env operator / dev) perilaku lama dipertahankan', () => {
    expect(() => buildS3Store(cfg('http://127.0.0.1:9000'), false)).not.toThrow();
  });
});

describe('koneksi bucket dengan guardedLookup', () => {
  let srv: http.Server;
  let port: number;
  let hits = 0;
  beforeAll(async () => {
    srv = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => srv.close(r)));

  it('nama yang me-resolve ke loopback ditolak saat connect; server internal tidak pernah menerima request', async () => {
    const s = new ObjectStore({ endpoint: `http://localhost:${port}`, region: 'auto', bucket: 'bkt', accessKeyId: 'a', secretAccessKey: 's', requestTimeoutMs: 2000, lookup: guardedLookup });
    const r = await probeObjectStore(s);
    expect(r).toMatchObject({ ok: false, failed_step: 'put' });
    expect(r.message).toMatch(/internal\/privat/);
    expect(JSON.stringify(r)).not.toMatch(/localhost|127\.0\.0\.1/);
    expect(hits).toBe(0);
  });
});

describe('probe terhadap endpoint jahat/lambat', () => {
  const objs = new Map<string, Buffer>();
  let mode: 'put-hang' | 'err-endless' | 'get-endless' = 'put-hang';
  let srv: http.Server;
  let port: number;
  const open = new Set<http.ServerResponse>();
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const key = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bkt\//, ''));
      if (req.method === 'DELETE') {
        objs.delete(key);
        return void res.writeHead(204).end();
      }
      if (req.method === 'PUT') {
        const parts: Buffer[] = [];
        req.on('data', (c) => parts.push(c));
        req.on('end', () => {
          if (mode === 'err-endless') {
            // Badan galat tanpa akhir: tetes terus sehingga timeout idle tidak pernah terpicu.
            res.writeHead(500);
            res.write('<Error><Code>InternalError</Code>');
            const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write('x'.repeat(1024))), 5);
            return;
          }
          objs.set(key, Buffer.concat(parts));
          if (mode === 'put-hang') return void open.add(res); // tersimpan, tapi respons tak pernah dikirim
          res.writeHead(200).end();
        });
        return;
      }
      const o = objs.get(key);
      if (!o) return void res.writeHead(404).end();
      if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.length }).end();
      res.writeHead(200);
      res.write(o);
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write('y'.repeat(1024))), 5);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(() => {
    for (const r of open) r.destroy();
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  });
  const mk = () => new ObjectStore({ endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'bkt', accessKeyId: 'a', secretAccessKey: 's', requestTimeoutMs: 300 });

  it('PUT timeout setelah objek tersimpan → objek _rave-probe/ tetap dibersihkan', async () => {
    mode = 'put-hang';
    objs.clear();
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'put' });
    expect(objs.size).toBe(0);
  });
  it('badan galat tanpa akhir tidak menggantung probe', async () => {
    mode = 'err-endless';
    objs.clear();
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'put' });
  }, 5000);
  it('GET dengan isi tanpa akhir dihentikan setelah melewati ukuran objek uji', async () => {
    mode = 'get-endless';
    objs.clear();
    const r = await probeObjectStore(mk());
    expect(r).toMatchObject({ ok: false, failed_step: 'get' });
    expect(objs.size).toBe(0);
  }, 5000);
});
