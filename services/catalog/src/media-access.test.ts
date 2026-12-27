import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkMediaSig, isPublicMediaFile, settings, signMediaUrl, signMediaUrlWindowed, signProtectedMediaUrl, type ServiceContext } from '@rave/service-kit';
import { testApp } from '@rave/service-kit/testing';

// ADR-0009: rendisi gratis lewat URL HMAC berjendela; saklar streaming.free_rendition_access public → sign → enforce.
const DIR = mkdtempSync(join(tmpdir(), 'rave-media-access-'));
process.env.UPLOAD_DIR = DIR;
const M = '/v1/catalog/media/';
const FREE = `${M}lagu.normal.m4a`;
const mode = (m: string) => settings.apply({ 'streaming.free_rendition_access': m, 'streaming.free_url_window_seconds': 3600 });
const check = (url: string) => {
  const u = new URL(url, 'http://x');
  return checkMediaSig(u.pathname, u.searchParams.get('exp') ?? undefined, u.searchParams.get('sig') ?? undefined);
};

afterEach(() => {
  vi.useRealTimers();
  mode('public');
});

describe('tanda tangan media', () => {
  it('berjendela: URL identik dalam satu jendela, exp di batas jendela dan tidak kurang dari minTtl', () => {
    vi.useFakeTimers();
    const base = 1_800_000_000; // kelipatan 3600
    const at = (s: number) => {
      vi.setSystemTime((base + s) * 1000);
      return signMediaUrlWindowed(FREE, 900, 3600);
    };
    const exp = (u: string) => Number(new URL(u, 'http://x').searchParams.get('exp'));
    expect(at(0)).toBe(at(2700));
    expect(exp(at(2700))).toBe(base + 3600);
    expect(exp(at(2701))).toBe(base + 7200);
  });

  it('menolak path/kualitas lain, kedaluwarsa (toleransi 60 dtk), dan exp di atas batas', () => {
    expect(check(signMediaUrl(FREE, 60))).toBe('signed');
    expect(check(signMediaUrl(FREE, 60).replace('normal.m4a', 'high.m4a'))).toBe('invalid');
    expect(check(signMediaUrl(FREE, -30))).toBe('signed');
    expect(check(signMediaUrl(FREE, -90))).toBe('expired');
    expect(check(signMediaUrl(FREE, 3 * 86_400))).toBe('invalid');
    expect(check(FREE)).toBe('unsigned');
    expect(check(`${FREE}?exp=9999999999`)).toBe('invalid');
  });

  it('daftar putih & penanda tangan mengikuti mode; gambar dan audio iklan selalu publik', () => {
    for (const [m, open, signed] of [['public', true, false], ['sign', true, true], ['enforce', false, true]] as const) {
      mode(m);
      expect(isPublicMediaFile('lagu.normal.m4a')).toBe(open);
      expect(signProtectedMediaUrl(FREE, 900).includes('sig=')).toBe(signed);
      expect(signProtectedMediaUrl('https://cdn.example.com/demo.mp3', 900)).toBe('https://cdn.example.com/demo.mp3');
      for (const f of ['a.jpg', 'a.ad.mp3']) {
        expect(isPublicMediaFile(f)).toBe(true);
        expect(signProtectedMediaUrl(M + f, 900)).toBe(M + f);
      }
    }
  });
});

describe('GET /v1/catalog/media/:file', () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  const get = (url: string, headers = {}) => app.inject({ method: 'GET', url, headers });
  beforeAll(async () => {
    for (const f of ['lagu.normal.m4a', 'lagu.high.m4a', 'iklan.ad.mp3']) writeFileSync(join(DIR, f), Buffer.alloc(500, 7));
    const { publicRoutes } = await import('./routes.js');
    app = await testApp((a) => publicRoutes(a, { db: {}, name: 'catalog' } as unknown as ServiceContext));
  });
  afterAll(async () => {
    await app?.close();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('public: tanpa tanda tangan tetap 200, cache maksimal 1 jam', async () => {
    const r = await get(FREE);
    expect([r.statusCode, r.headers['cache-control']]).toEqual([200, 'public, max-age=3600']);
  });

  it('sign: tanpa tanda tangan masih diterima dengan cache pendek; bertanda tangan ≤ sisa masa berlaku', async () => {
    mode('sign');
    const bare = await get(FREE);
    expect([bare.statusCode, bare.headers['cache-control']]).toEqual([200, 'public, max-age=3600']);
    const r = await get(signProtectedMediaUrl(FREE, 900));
    expect(r.statusCode).toBe(200);
    const age = Number(/^public, max-age=(\d+)$/.exec(String(r.headers['cache-control']))?.[1]);
    expect(age).toBeGreaterThan(890);
    expect(age).toBeLessThanOrEqual(4500);
  });

  it('enforce: tanpa/rusak/kedaluwarsa = 403; bertanda tangan 206; Premium tetap private; iklan tetap publik', async () => {
    mode('enforce');
    const ok = signProtectedMediaUrl(FREE, 900);
    for (const u of [FREE, `${ok}x`, signMediaUrl(FREE, -90)]) expect((await get(u)).statusCode).toBe(403);
    expect((await get(ok, { range: 'bytes=0-99' })).statusCode).toBe(206);
    const high = `${M}lagu.high.m4a`;
    expect((await get(high)).statusCode).toBe(403);
    expect((await get(signProtectedMediaUrl(high, 900))).headers['cache-control']).toBe('private, max-age=3600');
    expect((await get(`${M}iklan.ad.mp3`)).statusCode).toBe(200);
    mode('public');
    expect((await get(FREE)).statusCode).toBe(200);
  });
});
