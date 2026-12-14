// Alur upload gambar → WebP (Postgres ASLI, RAVE_PG_TEST_URL; kasus WebP butuh ffmpeg): sampul non-master dipadatkan jadi
// .webp ≤ 2560 px dan DB/URL mengikuti; artwork rilis tetap asli; berkas yang tak lebih kecil tetap asli; URL lama dialihkan.
import { deflateSync } from 'node:zlib';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7, migrate, settings, type Db, type ServiceContext } from '@rave/service-kit';
import { asService, authAs, testApp } from '@rave/service-kit/testing';
import { adminRoutes } from './admin.js';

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

describe.skipIf(!PG_URL)('catalog: poster event (unggah lokal) (Postgres asli)', () => {
  const schema = `ue_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  let hasFfmpeg = false;
  let promo: Record<string, string>;
  let artist: Record<string, string>;
  let outsider: Record<string, string>;
  let svc: Record<string, string>;
  const PROMO_ORG = uuidv7();
  const ARTIST_ORG = uuidv7();
  const OTHER_ORG = uuidv7();
  const USER = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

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
      await adminRoutes(a, ctx);
    });
    promo = await authAs({ sub: USER, roles: ['fan'], orgs: [{ id: PROMO_ORG, type: 'PROMOTOR', role: 'MEMBER' }] });
    artist = await authAs({ sub: uuidv7(), roles: ['fan'], orgs: [{ id: ARTIST_ORG, type: 'ARTIST', role: 'OWNER' }] });
    outsider = await authAs({ sub: uuidv7(), roles: ['fan'], orgs: [{ id: OTHER_ORG, type: 'PROMOTOR', role: 'OWNER' }] });
    svc = await asService();
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
    rmSync(UP, { recursive: true, force: true });
  });

  const create = (hh: Record<string, string>, p: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/v1/studio/uploads', headers: hh, payload: { kind: 'artwork', filename: 'poster.png', content_type: 'image/png', size: 1000, purpose: 'event', ...p } as any });

  it('ditolak: tanpa org_id (400), bukan anggota (403), org ARTIST (403), kind audio (400)', async () => {
    expect((await create(promo, {})).statusCode).toBe(400);
    expect((await create(promo, { org_id: 'bukan-uuid' })).statusCode).toBe(400);
    expect((await create(outsider, { org_id: PROMO_ORG })).statusCode).toBe(403);
    expect((await create(artist, { org_id: ARTIST_ORG })).statusCode).toBe(403);
    // Hak minimum: admin non-Super Admin tanpa keanggotaan org ditolak.
    const opsAdmin = await authAs({ sub: uuidv7(), roles: ['admin'], orgs: [] });
    expect((await create(opsAdmin, { org_id: PROMO_ORG })).statusCode).toBe(403);
    expect((await create(promo, { org_id: PROMO_ORG, kind: 'audio', filename: 'a.wav', content_type: 'audio/wav' })).statusCode).toBe(400);
    expect((await create(promo, { org_id: PROMO_ORG, filename: 'p.gif' })).statusCode).toBe(422);
    expect((await create(promo, { org_id: PROMO_ORG, size: 9 * 1024 * 1024 })).statusCode).toBe(422);
  });

  it('PUT < 600 px ditolak 422; ≥ 600 px diterima & org_id tersimpan; internal by-name', async () => {
    const put = async (body: Buffer) => {
      const c = await create(promo, { org_id: PROMO_ORG, size: body.length });
      expect(c.statusCode).toBe(201);
      const j = c.json() as any;
      const r = await app.inject({ method: 'PUT', url: j.upload_url, headers: { ...promo, 'content-type': 'image/png' }, payload: body });
      return { id: j.upload_id as string, status: r.statusCode, res: r.json() as any, created: j.public_url as string };
    };
    expect((await put(png(500, 900))).status).toBe(422);
    const ok = await put(png(700, 900));
    expect(ok.status).toBe(200);
    const name = ok.res.public_url.split('/').pop() as string;
    const r = await row(`SELECT org_id, purpose FROM uploads WHERE id = $1`, [ok.id]);
    expect(r.org_id).toBe(PROMO_ORG);
    expect(r.purpose).toBe('event');
    const g = await app.inject({ method: 'GET', url: `/internal/uploads/by-name/${name}`, headers: svc });
    expect(g.statusCode).toBe(200);
    expect(g.json()).toEqual({ name, purpose: 'event', user_id: USER, org_id: PROMO_ORG, completed: true });
    // belum selesai: completed=false
    const pend = await create(promo, { org_id: PROMO_ORG });
    const pj = pend.json() as any;
    const pg2 = await app.inject({ method: 'GET', url: `/internal/uploads/by-name/${pj.public_url.split('/').pop()}`, headers: svc });
    expect((pg2.json() as any).completed).toBe(false);
  });

  it('internal by-name: tidak ada → 404, nama berbahaya → 404, tanpa service → 403', async () => {
    expect((await app.inject({ method: 'GET', url: `/internal/uploads/by-name/${uuidv7()}.png`, headers: svc })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/internal/uploads/by-name/..%2F..%2Fetc%2Fpasswd', headers: svc })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/internal/uploads/by-name/x.png', headers: svc })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/internal/uploads/by-name/${uuidv7()}.png`, headers: promo })).statusCode).toBe(403);
  });
});
