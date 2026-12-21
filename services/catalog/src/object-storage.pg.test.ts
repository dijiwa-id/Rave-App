// Object storage S3 (ADR-0006) — Postgres ASLI (RAVE_PG_TEST_URL) + server S3 tiruan dalam proses: unggahan presigned langsung,
// konfirmasi + validasi server, karantina `incoming/`, penyajian dari bucket tanpa cache lokal (Range) dan kontrol akses media.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, migrate, settings, signMediaUrl, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const UP = mkdtempSync(join(tmpdir(), 'rave-s3-'));
process.env.UPLOAD_DIR = UP;

// S3 tiruan: path-style /bkt/<key>; mencatat objek & mengabaikan verifikasi tanda tangan (diuji terpisah dengan vektor AWS).
const objs = new Map<string, { body: Buffer; ct: string }>();
const calls: string[] = [];
const mock = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bkt\//, ''));
  calls.push(`${req.method} ${key}`);
  if (req.method === 'PUT') {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      objs.set(key, { body: Buffer.concat(parts), ct: String(req.headers['content-type']) });
      res.writeHead(200).end();
    });
    return;
  }
  const o = objs.get(key);
  if (!o) return void res.writeHead(404).end();
  if (req.method === 'DELETE') {
    objs.delete(key);
    return void res.writeHead(204).end();
  }
  if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.body.length, 'content-type': o.ct }).end();
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
  if (m) {
    const part = o.body.subarray(Number(m[1]), Number(m[2]) + 1);
    return void res.writeHead(206, { 'content-length': part.length, 'content-range': `bytes ${m[1]}-${m[2]}/${o.body.length}` }).end(part);
  }
  res.writeHead(200, { 'content-length': o.body.length, 'content-type': o.ct }).end(o.body);
});

/** WAV PCM 16-bit 44,1 kHz mono, `sec` detik sunyi-bernada. */
function wav(sec: number): Buffer {
  const n = 44100 * sec;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(44100, 24);
  b.writeUInt32LE(88200, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), 44 + i * 2);
  return b;
}

describe.skipIf(!PG_URL)('catalog: object storage s3 (Postgres asli + S3 tiruan)', () => {
  const schema = `os_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  let h: Record<string, string>;
  const USER = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  const create = async (size: number, filename = 'master.wav') => {
    const c = await app.inject({ method: 'POST', url: '/v1/studio/uploads', headers: h, payload: { kind: 'audio', filename, content_type: 'audio/wav', size, purpose: 'release' } as any });
    expect(c.statusCode).toBe(201);
    return c.json() as any;
  };
  const putDirect = async (direct: any, body: Buffer, mismatch = false) => {
    // fetch menetapkan Content-Length sendiri dari body; header bertanda tangan dibuang agar bisa mensimulasikan ukuran berbeda
    // (S3 sungguhan menolaknya karena content-length ikut ditandatangani; S3 tiruan tidak memverifikasi tanda tangan).
    const { 'content-length': _l, ...hd } = direct.headers;
    return fetch(direct.url, { method: 'PUT', headers: mismatch ? hd : direct.headers, body: new Uint8Array(body) });
  };

  beforeAll(async () => {
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { STORAGE_DRIVER: 's3', S3_ENDPOINT: `http://127.0.0.1:${(mock.address() as AddressInfo).port}`, S3_BUCKET: 'bkt', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'AKTEST', S3_SECRET_ACCESS_KEY: 'bucketsecret' });
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    const { studioRoutes } = await import('./studio.js');
    const { publicRoutes } = await import('./routes.js');
    settings.apply({ 'storage.max_upload_mb': 50, 'storage.quota_uploads_gb': 100, 'storage.allowed_audio_types': ['audio/wav'], 'transcoding.enabled': false });
    app = await testApp(async (a) => {
      const ctx = { db, name: 'catalog' } as unknown as ServiceContext;
      await publicRoutes(a, ctx);
      await studioRoutes(a, ctx);
    });
    h = await authAs({ sub: USER, roles: ['fan'] });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
    await new Promise((r) => mock.close(r));
    rmSync(UP, { recursive: true, force: true });
  });

  it('unggah langsung: presigned PUT → karantina → complete → uploads/, incoming/ dihapus, DB selesai', async () => {
    const body = wav(2);
    const c = await create(body.length);
    expect(c.direct.url).toContain(`/bkt/incoming/${c.upload_id}.wav?`);
    expect(c.direct.url).toContain('X-Amz-Signature=');
    expect(c.direct.url).not.toContain('bucketsecret');
    expect(c.direct.headers).toEqual({ 'content-type': 'audio/wav', 'content-length': String(body.length) });
    expect(c.direct.complete_url).toBe(`/v1/studio/uploads/${c.upload_id}/complete`);
    expect((await putDirect(c.direct, body)).status).toBe(200);
    expect(objs.has(`incoming/${c.upload_id}.wav`)).toBe(true);
    // Sebelum konfirmasi: tidak terlayani lewat jalur media (hanya prefiks uploads/ yang dibaca).
    const early = await app.inject({ method: 'GET', url: signMediaUrl(c.public_url, 60) });
    expect(early.statusCode).toBe(404);
    const done = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(done.statusCode).toBe(200);
    expect(done.json().meta.sample_rate).toBe(44100);
    expect(objs.get(`uploads/${c.upload_id}.wav`)?.body.equals(body)).toBe(true);
    expect(objs.has(`incoming/${c.upload_id}.wav`)).toBe(false);
    expect((await row(`SELECT completed_at, size FROM uploads WHERE id = $1`, [c.upload_id])).completed_at).toBeTruthy();
    // Konfirmasi ulang ditolak (immutable).
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })).statusCode).toBe(409);
  });

  it('penyajian dari bucket saat cache lokal kosong: master WAJIB bertanda tangan, Range 206', async () => {
    const body = wav(2);
    const c = await create(body.length);
    await putDirect(c.direct, body);
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })).statusCode).toBe(200);
    rmSync(join(UP, `${c.upload_id}.wav`)); // cache hilang → harus dari bucket
    expect(existsSync(join(UP, `${c.upload_id}.wav`))).toBe(false);
    const unsigned = await app.inject({ method: 'GET', url: c.public_url });
    expect(unsigned.statusCode).toBe(403);
    const badSig = await app.inject({ method: 'GET', url: `${c.public_url}?exp=${Math.floor(Date.now() / 1000) + 60}&sig=AAAA` });
    expect(badSig.statusCode).toBe(403);
    const full = await app.inject({ method: 'GET', url: signMediaUrl(c.public_url, 60) });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('audio/wav');
    expect(full.rawPayload.equals(body)).toBe(true);
    const part = await app.inject({ method: 'GET', url: signMediaUrl(c.public_url, 60), headers: { range: 'bytes=100-199' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${body.length}`);
    expect(part.rawPayload.equals(body.subarray(100, 200))).toBe(true);
    expect(readdirSync(UP).filter((f) => f.startsWith(c.upload_id))).toEqual([]); // streaming, tidak mengisi cache
  });

  it('ukuran objek ≠ deklarasi → 422 dan objek karantina dibuang', async () => {
    const body = wav(1);
    const c = await create(body.length);
    await putDirect(c.direct, Buffer.concat([body, Buffer.alloc(10)]), true);
    const r = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(r.statusCode).toBe(422);
    expect(objs.has(`incoming/${c.upload_id}.wav`)).toBe(false);
    expect(objs.has(`uploads/${c.upload_id}.wav`)).toBe(false);
  });

  it('isi bukan audio valid → 422, tidak pernah masuk uploads/', async () => {
    const junk = Buffer.alloc(5000, 7);
    const c = await create(junk.length);
    await putDirect(c.direct, junk);
    const r = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(r.statusCode).toBe(422);
    expect(objs.has(`uploads/${c.upload_id}.wav`)).toBe(false);
    expect(objs.has(`incoming/${c.upload_id}.wav`)).toBe(false);
    const r2 = await row(`SELECT completed_at, completing_at FROM uploads WHERE id = $1`, [c.upload_id]);
    expect(r2.completed_at).toBeNull();
    expect(r2.completing_at).toBeNull(); // klaim dilepas saat gagal
  });

  it('complete paralel: tepat satu berhasil, sisanya 409', async () => {
    const body = wav(2);
    const c = await create(body.length);
    await putDirect(c.direct, body);
    const rs = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })));
    const codes = rs.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409]);
    expect(objs.get(`uploads/${c.upload_id}.wav`)?.body.equals(body)).toBe(true);
    expect((await row(`SELECT completing_at, completed_at FROM uploads WHERE id = $1`, [c.upload_id])).completing_at).toBeNull();
  });

  it('klaim basi (>10 mnt) bisa direbut; klaim segar → 409', async () => {
    const body = wav(1);
    const c = await create(body.length);
    await putDirect(c.direct, body);
    await pool.query(`UPDATE uploads SET completing_at = now() WHERE id = $1`, [c.upload_id]);
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })).statusCode).toBe(409);
    await pool.query(`UPDATE uploads SET completing_at = now() - interval '11 minutes' WHERE id = $1`, [c.upload_id]);
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })).statusCode).toBe(200);
  });

  it('negative cache: nama media yang tidak ada tidak memicu panggilan bucket berulang', async () => {
    const name = `${uuidv7()}.webp`;
    calls.length = 0;
    for (let i = 0; i < 6; i++) expect((await app.inject({ method: 'GET', url: `/v1/catalog/media/${name}` })).statusCode).toBe(404);
    expect(calls.filter((c) => c.endsWith(name))).toHaveLength(1);
  });

  it('presigned PUT menandatangani content-length sesuai deklarasi', async () => {
    const c = await create(4321);
    expect(decodeURIComponent(c.direct.url)).toContain('X-Amz-SignedHeaders=content-length;content-type;host');
    expect(c.direct.headers['content-length']).toBe('4321');
  });

  it('complete tanpa PUT → 422; milik akun lain → 404', async () => {
    const c = await create(1000);
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h })).statusCode).toBe(422);
    const other = await authAs({ sub: uuidv7(), roles: ['fan'] });
    expect((await app.inject({ method: 'POST', url: c.direct.complete_url, headers: other })).statusCode).toBe(404);
  });

  it('GET status idempoten: processing saat diklaim, lalu public_url final + meta setelah complete (complete kedua tetap 409)', async () => {
    const body = wav(2);
    const c = await create(body.length);
    await putDirect(c.direct, body);
    const st0 = (await app.inject({ method: 'GET', url: `/v1/studio/uploads/${c.upload_id}`, headers: h })).json();
    expect(st0).toMatchObject({ completed_at: null, processing: false, public_url: null, meta: {}, warnings: [] });
    expect(st0.stored_name).toBeUndefined();
    await pool.query(`UPDATE uploads SET completing_at = now() WHERE id = $1`, [c.upload_id]);
    expect((await app.inject({ method: 'GET', url: `/v1/studio/uploads/${c.upload_id}`, headers: h })).json().processing).toBe(true);
    await pool.query(`UPDATE uploads SET completing_at = NULL WHERE id = $1`, [c.upload_id]);
    const done = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(done.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(again.statusCode).toBe(409);
    const st = (await app.inject({ method: 'GET', url: `/v1/studio/uploads/${c.upload_id}`, headers: h })).json();
    expect(st.completed_at).toBeTruthy();
    expect(st.processing).toBe(false);
    expect(st.public_url).toBe(done.json().public_url);
    expect(st.meta.sample_rate).toBe(done.json().meta.sample_rate);
    expect(st.transcode_status).toBe(done.json().transcode_status);
    // milik akun lain → 404
    const other = await authAs({ sub: uuidv7(), roles: ['fan'] });
    expect((await app.inject({ method: 'GET', url: `/v1/studio/uploads/${c.upload_id}`, headers: other })).statusCode).toBe(404);
  });

  it('GET status poster non-release mengembalikan URL final .webp (bukan public_url dari create)', async () => {
    const { ffmpegPath } = await import('./audio.js');
    const pngPath = join(UP, 'gen-cover.png');
    execFileSync(ffmpegPath() ?? 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=600x600', '-frames:v', '1', pngPath]);
    const png = readFileSync(pngPath);
    const cr = await app.inject({ method: 'POST', url: '/v1/studio/uploads', headers: h, payload: { kind: 'artwork', filename: 'c.png', content_type: 'image/png', size: png.length, purpose: 'playlist' } as any });
    expect(cr.statusCode).toBe(201);
    const c = cr.json() as any;
    await putDirect(c.direct, png);
    const done = await app.inject({ method: 'POST', url: c.direct.complete_url, headers: h });
    expect(done.statusCode).toBe(200);
    const st = (await app.inject({ method: 'GET', url: `/v1/studio/uploads/${c.upload_id}`, headers: h })).json();
    expect(st.public_url).toBe(done.json().public_url);
    expect(st.public_url.endsWith('.webp')).toBe(true);
    expect(c.public_url.endsWith('.webp')).toBe(false);
    expect(st.meta).toEqual({}); // dimensi asli tidak tersedia dari .webp hasil kompaksi; klien tak bergantung padanya
  });

  it('jalur cadangan membersihkan sisa incoming/ (DELETE idempoten)', async () => {
    const body = wav(1);
    const c = await create(body.length);
    objs.set(`incoming/${c.upload_id}.wav`, { body, ct: 'audio/wav' }); // PUT direct 100% lalu klien jatuh ke API
    const r = await app.inject({ method: 'PUT', url: c.upload_url, headers: { ...h, 'content-type': 'audio/wav' }, payload: body });
    expect(r.statusCode).toBe(200);
    expect(objs.has(`incoming/${c.upload_id}.wav`)).toBe(false);
    expect(objs.has(`uploads/${c.upload_id}.wav`)).toBe(true);
  });

  it('jalur cadangan: PUT lewat server tetap jalan dan di-mirror ke bucket', async () => {
    const body = wav(1);
    const c = await create(body.length);
    const r = await app.inject({ method: 'PUT', url: c.upload_url, headers: { ...h, 'content-type': 'audio/wav' }, payload: body });
    expect(r.statusCode).toBe(200);
    expect(objs.get(`uploads/${c.upload_id}.wav`)?.body.equals(body)).toBe(true);
  });
});
