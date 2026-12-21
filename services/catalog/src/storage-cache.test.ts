// Konsumen berkas lokal + eviction cache (ADR-0006 tahap 2, #38) dengan S3 tiruan dalam proses (tanpa MinIO).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// UPLOAD_DIR & driver dibaca saat modul dimuat → set sebelum import dinamis.
const DIR = mkdtempSync(join(tmpdir(), 'rave-cache-'));
process.env.UPLOAD_DIR = DIR;
const objs = new Map<string, Buffer>();
const calls: string[] = [];
const mock = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bkt\//, ''));
  calls.push(`${req.method} ${key}`);
  const o = objs.get(key);
  if (!o) return void res.writeHead(404).end();
  if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.length }).end();
  res.writeHead(200, { 'content-length': o.length }).end(o);
});
await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
Object.assign(process.env, {
  STORAGE_DRIVER: 's3',
  S3_ENDPOINT: `http://127.0.0.1:${(mock.address() as AddressInfo).port}`,
  S3_BUCKET: 'bkt',
  S3_REGION: 'auto',
  S3_ACCESS_KEY_ID: 'AKTEST',
  S3_SECRET_ACCESS_KEY: 'bucketsecret',
});
delete process.env.UPLOAD_CACHE_EVICT;

const { ensureLocal, evictLocalCache, cacheEvictionEnabled, cacheEvictionJob } = await import('./storage.js');
const { fakeDb } = await import('@rave/service-kit/testing');
const { localCover } = await import('./share.js');
const { artworkSize } = await import('./admin.js');
const { resolveSource } = await import('./spectrum.js');
const { offlineArtifactJob } = await import('./offline.js');

afterAll(() => mock.close());

/** PNG minimal 3000×3000 (hanya header, cukup untuk imageSize). */
const png = () => {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(3000, 16);
  b.writeUInt32BE(3000, 20);
  return b;
};
const put = (name: string, body: Buffer) => objs.set(`uploads/${name}`, body);
const log = { info: () => {}, warn: () => {}, error: () => {} };

describe('ensureLocal (driver s3 tiruan)', () => {
  it('mengunduh dari bucket ke cache; panggilan kedua tidak ke bucket; tidak ada → false; nama tidak sah → false tanpa panggilan', async () => {
    put('a1.png', png());
    calls.length = 0;
    expect(await ensureLocal('a1.png')).toBe(true);
    expect(existsSync(join(DIR, 'a1.png'))).toBe(true);
    expect(readdirSync(DIR).filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(await ensureLocal('a1.png')).toBe(true);
    expect(calls).toEqual(['GET uploads/a1.png']);
    expect(await ensureLocal('tidak-ada.png')).toBe(false);
    calls.length = 0;
    for (const bad of ['..', '.env', 'a/b.png', '../x.png', '']) expect(await ensureLocal(bad)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('konsumen memakai ensureLocal', () => {
  it('share.localCover: sampul hanya di bucket → diunduh; tidak ada → null; eksternal → null', async () => {
    put('cover1.png', png());
    const p = await localCover('/v1/catalog/media/cover1.png?w=1280');
    expect(p).toBe(join(DIR, 'cover1.png'));
    expect(await localCover('/v1/catalog/media/hilang1.png')).toBeNull();
    expect(await localCover('https://cdn.example/x.png')).toBeNull();
  });

  it('admin.artworkSize: header gambar dibaca setelah diunduh dari bucket', async () => {
    put('cover2.png', png());
    expect(await artworkSize('/v1/catalog/media/cover2.png')).toMatchObject({ width: 3000, height: 3000 });
    expect(await artworkSize('/v1/catalog/media/hilang2.png')).toBeNull();
  });

  it('spectrum.resolveSource: rendisi hanya di bucket → src lokal hasil unduhan', async () => {
    put('lagu1.high.m4a', Buffer.from('audio-bytes'));
    const db = fakeDb((sql) =>
      sql.includes('FROM tracks t') ? [{ audio_url: '/v1/catalog/media/lagu1.wav', duration_ms: 1000, stored_name: 'lagu1.wav', renditions: { high: { url: '/v1/catalog/media/lagu1.high.m4a' } } }] : [],
    );
    const r = await resolveSource(db.db as any, '0190a000-0000-7000-8000-0000000000d1');
    expect(r).toMatchObject({ src: join(DIR, 'lagu1.high.m4a'), label: 'high' });
  });

  it('offline job: rendisi sumber hanya di bucket → artefak dibangun; sumber tidak ada → pending + error', async () => {
    put('lagu2.normal.m4a', Buffer.alloc(50_000, 7));
    const mk = (source: string) => {
      const row: any = { id: '0190a000-0000-7000-8000-0000000000e1', content_kind: 'track', content_id: 'x', rendition: 'normal', source_file: source, version: 1, attempts: 1, path: null };
      const state: any = { ready: false, err: null };
      const f = fakeDb((sql, p) => {
        if (sql.startsWith("UPDATE offline_artifacts SET status = 'processing'")) return [row];
        if (sql.startsWith("UPDATE offline_artifacts SET status = 'ready'")) {
          state.ready = true;
          state.path = p[1];
          return [{ id: row.id }];
        }
        if (sql.startsWith('UPDATE offline_artifacts SET status = $2')) state.err = p[2];
        return [];
      });
      return { db: f.db, state };
    };
    const ok = mk('lagu2.normal.m4a');
    await offlineArtifactJob.run({ db: ok.db, log } as any);
    expect(ok.state.ready).toBe(true);
    expect(existsSync(join(DIR, ok.state.path))).toBe(true);
    const bad = mk('lagu3.normal.m4a');
    await offlineArtifactJob.run({ db: bad.db, log } as any);
    expect(bad.state.ready).toBe(false);
    expect(bad.state.err).toMatch(/tidak ditemukan/);
  });
});

describe('eviction cache lokal', () => {
  const age = (name: string, minAgo: number) => {
    const t = new Date(Date.now() - minAgo * 60_000);
    utimesSync(join(DIR, name), t, t);
  };
  const setup = () => {
    const d = mkdtempSync(join(tmpdir(), 'rave-evict-'));
    const f = (name: string, n: number, minAgo: number, inBucket = true, bucketSize = n) => {
      writeFileSync(join(d, name), Buffer.alloc(n, 1));
      const t = new Date(Date.now() - minAgo * 60_000);
      utimesSync(join(d, name), t, t);
      if (inBucket) put(name, Buffer.alloc(bucketSize, 1));
    };
    return { d, f };
  };

  it('bawaan MATI: flag tidak diset → job tidak menghapus apa pun', async () => {
    expect(cacheEvictionEnabled()).toBe(false);
    put('keep1.bin', Buffer.alloc(10));
    expect(await ensureLocal('keep1.bin')).toBe(true);
    age('keep1.bin', 600);
    process.env.UPLOAD_CACHE_MAX_MB = '64';
    await cacheEvictionJob.run({ log } as any);
    expect(existsSync(join(DIR, 'keep1.bin'))).toBe(true);
    delete process.env.UPLOAD_CACHE_MAX_MB;
  });

  it('LRU: yang paling lama dihapus dulu sampai ≤ batas; hanya yang terkonfirmasi di bucket; ofl-/.part/baru/subfolder aman', async () => {
    const { d, f } = setup();
    const MB = 1024 * 1024;
    mkdirSync(join(d, 'variants'));
    writeFileSync(join(d, 'variants', 'v.webp'), Buffer.alloc(MB));
    f('tua.bin', MB, 300);
    f('sedang.bin', MB, 200);
    f('baru.bin', MB, 1); // < minAge
    f('sendiri.bin', MB, 400, false); // tidak ada di bucket → salinan tunggal
    f('beda.bin', MB, 350, true, MB - 1); // ukuran bucket berbeda → jangan hapus
    f('ofl-x.rofl', MB, 900, false);
    f('lagu.wav.abc.part', MB, 900, false);
    const r = await evictLocalCache({ dir: d, maxBytes: 4 * MB, minAgeMs: 30 * 60_000 });
    const left = readdirSync(d).sort();
    // total 7 MB > 4 MB: sendiri (tak ada di bucket) & beda (ukuran beda) dilewati; tua (300) dan sedang (200) dievict; baru < minAge → berhenti.
    expect(left).toEqual(['baru.bin', 'beda.bin', 'lagu.wav.abc.part', 'ofl-x.rofl', 'sendiri.bin', 'variants']);
    expect(r.evicted).toBe(2);
    expect(r.freedBytes).toBe(2 * MB);
  });

  it('galat bucket tidak menghapus berkas', async () => {
    const { d, f } = setup();
    f('x.bin', 1024 * 1024, 300);
    const r = await evictLocalCache({ dir: d, maxBytes: 64, minAgeMs: 60_000, store: { head: async () => { throw new Error('boom'); } } });
    expect(r.evicted).toBe(0);
    expect(existsSync(join(d, 'x.bin'))).toBe(true);
  });
  it('nama aneh (titik di depan, spasi, unicode, tanpa ekstensi) & berkas sudah ≤ batas: tidak pernah dievict', async () => {
    const { d, f } = setup();
    for (const n of ['.hidden', 'spasi file.bin', 'lagu é.bin', 'a+b.bin']) f(n, 1024, 300);
    f('ok.bin', 1024, 300);
    const r = await evictLocalCache({ dir: d, maxBytes: 1, minAgeMs: 60_000 });
    // hanya nama sah (SAFE_NAME) yang boleh jadi kandidat
    expect(readdirSync(d).sort()).toEqual(['.hidden', 'a+b.bin', 'lagu é.bin', 'spasi file.bin']);
    expect(r.evicted).toBe(1);
    const r2 = await evictLocalCache({ dir: d, maxBytes: 1024 * 1024, minAgeMs: 60_000 });
    expect(r2.evicted).toBe(0); // di bawah batas → no-op
  });

  it('HEAD null (tidak ada di bucket) & tanpa store (driver local) → tidak ada yang dihapus; berkas persis di batas minAge ikut aman', async () => {
    const { d, f } = setup();
    f('solo.bin', 1024, 300, false);
    expect((await evictLocalCache({ dir: d, maxBytes: 1, minAgeMs: 60_000, store: { head: async () => null } })).evicted).toBe(0);
    expect((await evictLocalCache({ dir: d, maxBytes: 1, minAgeMs: 60_000, store: null })).evicted).toBe(0);
    const now = Date.now();
    f('edge.bin', 1024, 5);
    expect((await evictLocalCache({ dir: d, maxBytes: 1, minAgeMs: 10 * 60_000, now })).evicted).toBe(0); // 5 mnt < 10 mnt
    expect(existsSync(join(d, 'edge.bin'))).toBe(true);
  });

  it('flag menyala + driver s3: job benar-benar menghapus berkas lama yang terkonfirmasi; ensureLocal mengunduh ulang sesudahnya', async () => {
    process.env.UPLOAD_CACHE_EVICT = '1';
    process.env.UPLOAD_CACHE_MAX_MB = '64';
    process.env.UPLOAD_CACHE_MIN_AGE_MIN = '1';
    try {
      expect(cacheEvictionEnabled()).toBe(true);
      const MB = 1024 * 1024;
      put('big1.bin', Buffer.alloc(40 * MB, 1));
      put('big2.bin', Buffer.alloc(40 * MB, 2));
      expect(await ensureLocal('big1.bin')).toBe(true);
      expect(await ensureLocal('big2.bin')).toBe(true);
      age('big1.bin', 600);
      age('big2.bin', 300);
      await cacheEvictionJob.run({ log } as any);
      expect(existsSync(join(DIR, 'big1.bin'))).toBe(false);
      expect(existsSync(join(DIR, 'big2.bin'))).toBe(true);
      expect(await ensureLocal('big1.bin')).toBe(true); // unduh ulang
      expect(existsSync(join(DIR, 'big1.bin'))).toBe(true);
    } finally {
      delete process.env.UPLOAD_CACHE_EVICT;
      delete process.env.UPLOAD_CACHE_MAX_MB;
      delete process.env.UPLOAD_CACHE_MIN_AGE_MIN;
    }
  });
});
