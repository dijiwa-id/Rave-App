// #14: token HLS siaran bertiket terikat akun + pendek; siaran publik tetap anonim.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authAs, testApp } from '@rave/service-kit/testing';
import { playbackToken, routes, verifyToken } from './routes.js';

const S = '0190a000-0000-7000-8000-0000000d0001';
const A = '0190a000-0000-7000-8000-0000000d00a1';
const B = '0190a000-0000-7000-8000-0000000d00b2';

afterEach(() => vi.useRealTimers());

describe('token pemutaran HLS', () => {
  it('siaran bertiket: token memuat akun & umur 10 menit; siaran publik: anonim 6 jam', () => {
    const now = Math.floor(Date.now() / 1000);
    const t = playbackToken(S, A);
    expect(verifyToken(S, t.token)).toEqual({ uid: A });
    expect(t.exp - now).toBeLessThanOrEqual(600);
    const pub = playbackToken(S);
    expect(verifyToken(S, pub.token)).toEqual({ uid: '-' });
    expect(pub.exp - now).toBeGreaterThan(3600);
  });

  it('uid tidak bisa diganti (tanda tangan mencakup uid), stream lain & kedaluwarsa ditolak', () => {
    const t = playbackToken(S, A).token;
    const [exp, , sig] = t.split('.');
    expect(verifyToken(S, `${exp}.${B}.${sig}`)).toBeNull();
    expect(verifyToken(S, `${exp}.-.${sig}`)).toBeNull(); // menurunkan jadi "publik" juga ditolak
    expect(verifyToken('0190a000-0000-7000-8000-0000000d0002', t)).toBeNull();
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect(verifyToken(S, t)).toBeNull();
    expect(verifyToken(S, 'sampah')).toBeNull();
  });
});

describe('GET /v1/live/hls — pemakaian oleh akun lain', () => {
  it('Bearer akun lain / tanpa Bearer → 403; token publik tidak butuh akun (sampai cek berkas → 404)', async () => {
    const app = await testApp((a) => routes(a, { db: {} as any, name: 'live', log: { warn() {}, info() {}, error() {} } } as any, {} as any));
    const url = (tok: string) => `/v1/live/hls/${S}/index.m3u8?token=${encodeURIComponent(tok)}`;
    const bound = playbackToken(S, A).token;
    const asB = await app.inject({ method: 'GET', url: url(bound), headers: await authAs({ sub: B }) });
    expect(asB.statusCode).toBe(403);
    expect(asB.json().detail ?? asB.body).toMatch(/akun lain/);
    expect((await app.inject({ method: 'GET', url: url(bound) })).statusCode).toBe(403);
    const asA = await app.inject({ method: 'GET', url: url(bound), headers: await authAs({ sub: A }) });
    expect(asA.statusCode).toBe(404); // lolos otorisasi; playlist memang belum ada di disk uji
    const anon = await app.inject({ method: 'GET', url: url(playbackToken(S).token) });
    expect(anon.statusCode).toBe(404);
  });
});
