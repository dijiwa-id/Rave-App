// Alur upload gambar → WebP (Postgres ASLI, RAVE_PG_TEST_URL; kasus WebP butuh ffmpeg): sampul non-master dipadatkan jadi
// .webp ≤ 2560 px dan DB/URL mengikuti; artwork rilis tetap asli; berkas yang tak lebih kecil tetap asli; URL lama dialihkan.
import { deflateSync } from 'node:zlib';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, migrate, settings, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const UP = mkdtempSync(join(tmpdir(), 'rave-upl-'));
process.env.UPLOAD_DIR = UP; // dibaca saat storage.ts di-import (dinamis di bawah)

/** PNG RGB valid w×h berisi gradasi (cukup besar agar WebP jelas lebih kecil); 1×1 untuk kasus "tak lebih kecil". */
function png(w: number, h: number): Buffer {
  const crc = (b: Buffer) => {
    let c = ~0;
    for (const x of b) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (t: string, d: Buffer) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1) + 1 + x * 3;
    raw[o] = (x * 7 + y) & 255;
    raw[o + 1] = (y * 5 + x * 3) & 255;
    raw[o + 2] = ((x ^ y) * 11) & 255;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe.skipIf(!PG_URL)('catalog: upload gambar → WebP (Postgres asli)', () => {
  const schema = `uw_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  let hasFfmpeg = false;
  let h: Record<string, string>;
  const USER = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  const upload = async (purpose: string, filename: string, body: Buffer) => {
    const c = await app.inject({ method: 'POST', url: '/v1/studio/uploads', headers: h, payload: { kind: 'artwork', filename, content_type: 'image/png', size: body.length, purpose } as any });
    expect(c.statusCode).toBe(201);
    const { upload_id, upload_url, public_url } = c.json() as any;
    const r = await app.inject({ method: 'PUT', url: upload_url, headers: { ...h, 'content-type': 'image/png' }, payload: body });
    return { id: upload_id as string, created: public_url as string, put: r.statusCode, res: r.json() as any };
  };

  beforeAll(async () => {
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
    const { ffmpegPath } = await import('./audio.js');
    hasFfmpeg = !!ffmpegPath();
    settings.apply({ 'storage.max_upload_mb': 50, 'storage.quota_uploads_gb': 100, 'storage.allowed_image_types': ['image/jpeg', 'image/png'] });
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
    rmSync(UP, { recursive: true, force: true });
  });

  it('sampul playlist: disimpan sebagai .webp lebih kecil, DB & public_url mengikuti, berkas asli dihapus', async (ctx) => {
    if (!hasFfmpeg) return ctx.skip();
    const src = png(1400, 1400);
    const u = await upload('playlist', 'cover.png', src);
    expect(u.put).toBe(200);
    expect(u.res.public_url).toBe(`/v1/catalog/media/${u.id}.webp`);
    const r = await row(`SELECT stored_name, size, completed_at FROM uploads WHERE id = $1`, [u.id]);
    expect(r.stored_name).toBe(`${u.id}.webp`);
    expect(r.completed_at).toBeTruthy();
    expect(existsSync(join(UP, `${u.id}.webp`))).toBe(true);
    expect(existsSync(join(UP, `${u.id}.png`))).toBe(false);
    expect(Number(r.size)).toBe(statSync(join(UP, `${u.id}.webp`)).size);
    expect(Number(r.size)).toBeLessThan(src.length);
    const get = await app.inject({ method: 'GET', url: u.res.public_url, headers: { accept: 'image/webp' } });
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/webp');
  });

  it('URL lama dari POST (…png) dialihkan 308 ke …webp, query ikut', async (ctx) => {
    if (!hasFfmpeg) return ctx.skip();
    const u = await upload('playlist', 'cover2.png', png(1300, 1300));
    const old = await app.inject({ method: 'GET', url: `${u.created}?w=320` });
    expect(old.statusCode).toBe(308);
    expect(old.headers.location).toBe(`/v1/catalog/media/${u.id}.webp?w=320`);
  });

  it('sisi terpanjang > 2560 px diperkecil ke 2560', async (ctx) => {
    if (!hasFfmpeg) return ctx.skip();
    const u = await upload('podcast', 'wide.png', png(2800, 1575));
    const { spawnSync } = await import('node:child_process');
    const { ffmpegPath } = await import('./audio.js');
    const p = spawnSync(ffmpegPath()!, ['-hide_banner', '-i', join(UP, `${u.id}.webp`)], { encoding: 'utf8' });
    expect(`${p.stderr}`).toMatch(/\b2560x1440\b/);
  });

  it('artwork rilis TIDAK dikonversi (master distribusi): tetap .png asli', async () => {
    const src = png(1200, 1200);
    const u = await upload('release', 'master.png', src);
    expect(u.put).toBe(200);
    expect(u.res.public_url).toBe(u.created);
    const r = await row(`SELECT stored_name, size FROM uploads WHERE id = $1`, [u.id]);
    expect(r.stored_name).toBe(`${u.id}.png`);
    expect(Number(r.size)).toBe(src.length);
    expect(statSync(join(UP, r.stored_name)).size).toBe(src.length);
    expect(existsSync(join(UP, `${u.id}.webp`))).toBe(false);
  });
});
