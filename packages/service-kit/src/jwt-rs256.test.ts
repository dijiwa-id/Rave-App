// Issue #39 tahap 1: HS256 (legacy) + RS256 + JWKS, tanpa alg-confusion.
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { SignJWT, exportJWK } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from './config.js';
import { ACCESS_TOKEN_TTL_SEC, serviceToken, signAccessToken, verifyAccessToken } from './auth.js';
import { publicJwks, resetJwtKeysForTests, rsaThumbprint } from './jwt-keys.js';

const user = { sub: '01900000-0000-7000-8000-000000000001', roles: ['fan' as const], orgs: [] };
const pair = (bits = 2048) => generateKeyPairSync('rsa', { modulusLength: bits });
const pem = (k: any) => k.export({ type: 'pkcs8', format: 'pem' }) as string;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SAVED = { ...process.env };

function setKeys(env: Record<string, string | undefined>) {
  for (const k of ['JWT_SIGN_ALG', 'JWT_PRIVATE_KEY_PEM', 'JWT_PRIVATE_KEY_FILE', 'JWT_PUBLIC_JWKS', 'JWT_PUBLIC_JWKS_FILE']) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  resetJwtKeysForTests();
}
const jwksOf = async (...pubs: any[]) => JSON.stringify({ keys: await Promise.all(pubs.map((p) => exportJWK(p))) });

beforeEach(() => setKeys({}));
afterEach(() => {
  process.env = { ...SAVED };
  resetJwtKeysForTests();
});

describe('JWT default (HS256) tidak berubah', () => {
  it('menerbitkan HS256 tanpa kid dan memverifikasinya', async () => {
    const t = await signAccessToken(user);
    expect(JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString())).toEqual({ alg: 'HS256' });
    expect((await verifyAccessToken(t)).sub).toBe(user.sub);
  });
});

describe('RS256', () => {
  it('JWT_SIGN_ALG=RS256 menerbitkan RS256 dengan kid aktif; HS256 lama tetap diterima', async () => {
    const { privateKey, publicKey } = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(privateKey) });
    const legacy = await signAccessToken(user, 60, { alg: 'HS256' });
    const t = await signAccessToken(user);
    const h = JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString());
    expect(h.alg).toBe('RS256');
    expect(h.kid).toBe(rsaThumbprint(await exportJWK(publicKey)));
    expect((await verifyAccessToken(t)).sub).toBe(user.sub);
    expect((await verifyAccessToken(legacy)).sub).toBe(user.sub);
  });

  it('PEM dengan \\n ter-escape (env_file satu baris) diterima', async () => {
    const { privateKey } = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(privateKey).trim().replace(/\n/g, '\\n') });
    expect((await verifyAccessToken(await signAccessToken(user))).sub).toBe(user.sub);
  });

  it('RS256 tanpa kunci terkonfigurasi di produksi gagal-tertutup (tidak jatuh ke HS256)', async () => {
    const was = config.isDev;
    (config as any).isDev = false;
    try {
      setKeys({ JWT_SIGN_ALG: 'RS256' });
      await expect(signAccessToken(user)).rejects.toThrow(/JWT_PRIVATE_KEY/);
    } finally {
      (config as any).isDev = was;
    }
  });

  it('JWT_SIGN_ALG tak dikenal ditolak', async () => {
    setKeys({ JWT_SIGN_ALG: 'none' });
    await expect(signAccessToken(user)).rejects.toThrow(/JWT_SIGN_ALG/);
  });

  it('kid tak dikenal / tanpa kid ditolak', async () => {
    const a = pair(), b = pair();
    setKeys({ JWT_PUBLIC_JWKS: await jwksOf(a.publicKey) });
    const mk = (k: any, kid?: string) =>
      new SignJWT({ roles: ['fan'] }).setProtectedHeader(kid ? { alg: 'RS256', kid } : { alg: 'RS256' }).setSubject('x').setIssuer('rave-iam').setAudience('rave').setExpirationTime('5m').sign(k);
    await expect(verifyAccessToken(await mk(b.privateKey, 'tidak-ada'))).rejects.toThrow();
    await expect(verifyAccessToken(await mk(a.privateKey))).rejects.toThrow();
    // kid benar tetapi ditandatangani kunci lain
    await expect(verifyAccessToken(await mk(b.privateKey, rsaThumbprint(await exportJWK(a.publicKey))))).rejects.toThrow();
    // kontrol positif
    expect((await verifyAccessToken(await mk(a.privateKey, rsaThumbprint(await exportJWK(a.publicKey))))).sub).toBe('x');
  });

  it('alg none ditolak', async () => {
    const t = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'x', roles: ['admin', 'superadmin'], iss: 'rave-iam', aud: 'rave', exp: Math.floor(Date.now() / 1000) + 600 })}.`;
    await expect(verifyAccessToken(t)).rejects.toThrow();
  });

  it('alg-confusion: HS256 yang dihitung dengan kunci publik RSA (JWK/PEM) sebagai secret ditolak', async () => {
    const a = pair();
    setKeys({ JWT_PUBLIC_JWKS: await jwksOf(a.publicKey) });
    const jwk = publicJwks().keys[0];
    const spki = a.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    for (const secret of [spki, jwk.n, JSON.stringify(jwk)]) {
      const head = b64({ alg: 'HS256', typ: 'JWT', kid: jwk.kid });
      const body = b64({ sub: 'x', roles: ['superadmin'], iss: 'rave-iam', aud: 'rave', exp: Math.floor(Date.now() / 1000) + 600 });
      const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
      await expect(verifyAccessToken(`${head}.${body}.${sig}`)).rejects.toThrow();
    }
  });

  it('alg-confusion terbalik: token berlabel RS256 yang ditandatangani HMAC ditolak', async () => {
    const a = pair();
    setKeys({ JWT_PUBLIC_JWKS: await jwksOf(a.publicKey) });
    const kid = publicJwks().keys[0].kid;
    const head = b64({ alg: 'RS256', typ: 'JWT', kid });
    const body = b64({ sub: 'x', roles: ['admin'], iss: 'rave-iam', aud: 'rave', exp: Math.floor(Date.now() / 1000) + 600 });
    const sig = createHmac('sha256', config.jwtSecret).update(`${head}.${body}`).digest('base64url');
    await expect(verifyAccessToken(`${head}.${body}.${sig}`)).rejects.toThrow();
  });

  it('token kedaluwarsa ditolak (RS256 & HS256)', async () => {
    const { privateKey } = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(privateKey) });
    await expect(verifyAccessToken(await signAccessToken(user, -10))).rejects.toThrow(/exp/);
    await expect(verifyAccessToken(await signAccessToken(user, -10, { alg: 'HS256' }))).rejects.toThrow(/exp/);
  });

  it('issuer/audience salah ditolak', async () => {
    const { privateKey } = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(privateKey) });
    const kid = publicJwks().keys[0].kid;
    const bad = await new SignJWT({ roles: ['fan'] }).setProtectedHeader({ alg: 'RS256', kid }).setSubject('x').setIssuer('lain').setAudience('rave').setExpirationTime('5m').sign(privateKey);
    await expect(verifyAccessToken(bad)).rejects.toThrow();
  });

  it('rotasi: kunci lama di JWKS tetap diterima setelah penerbit pindah ke kunci baru; kunci yang dibuang ditolak', async () => {
    const oldK = pair(), newK = pair();
    // Fase 1: penerbit masih kunci lama
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(oldK.privateKey), JWT_PUBLIC_JWKS: await jwksOf(oldK.publicKey, newK.publicKey) });
    const tOld = await signAccessToken(user);
    // Fase 2: penerbit pindah ke kunci baru, JWKS masih memuat keduanya
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(newK.privateKey), JWT_PUBLIC_JWKS: await jwksOf(oldK.publicKey, newK.publicKey) });
    const tNew = await signAccessToken(user);
    expect(JSON.parse(Buffer.from(tOld.split('.')[0], 'base64url').toString()).kid).not.toBe(JSON.parse(Buffer.from(tNew.split('.')[0], 'base64url').toString()).kid);
    expect((await verifyAccessToken(tOld)).sub).toBe(user.sub);
    expect((await verifyAccessToken(tNew)).sub).toBe(user.sub);
    // Fase 3: kunci lama dibuang
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(newK.privateKey), JWT_PUBLIC_JWKS: await jwksOf(newK.publicKey) });
    await expect(verifyAccessToken(tOld)).rejects.toThrow();
    expect((await verifyAccessToken(tNew)).sub).toBe(user.sub);
  });

  it('service yang hanya punya JWKS (tanpa kunci privat) memverifikasi tetapi tidak bisa menerbitkan RS256', async () => {
    const a = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PUBLIC_JWKS: await jwksOf(a.publicKey) });
    await expect(signAccessToken(user)).rejects.toThrow(/JWT_PRIVATE_KEY/);
    const kid = publicJwks().keys[0].kid;
    const t = await new SignJWT({ roles: ['fan'] }).setProtectedHeader({ alg: 'RS256', kid }).setSubject('x').setIssuer('rave-iam').setAudience('rave').setExpirationTime('5m').sign(a.privateKey);
    expect((await verifyAccessToken(t)).sub).toBe('x');
  });

  it('token service-to-service tetap HS256 walau penerbitan RS256', async () => {
    const { privateKey } = pair();
    setKeys({ JWT_SIGN_ALG: 'RS256', JWT_PRIVATE_KEY_PEM: pem(privateKey) });
    const t = await serviceToken('uji');
    expect(JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString()).alg).toBe('HS256');
  });
});

describe('JWKS & validasi kunci', () => {
  it('hanya memuat kunci publik RS256 (tanpa komponen privat), kid = thumbprint, tanpa duplikat', async () => {
    const a = pair(), b = pair();
    setKeys({ JWT_PRIVATE_KEY_PEM: pem(a.privateKey), JWT_PUBLIC_JWKS: await jwksOf(a.publicKey, b.publicKey) });
    const { keys } = publicJwks();
    expect(keys).toHaveLength(2);
    for (const k of keys) {
      expect(Object.keys(k).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
      expect(k).toMatchObject({ kty: 'RSA', alg: 'RS256', use: 'sig' });
      expect(k.kid).toBe(rsaThumbprint(k));
    }
  });

  it('menolak JWKS berisi bagian privat, kunci non-RSA, atau RSA < 2048 bit', async () => {
    const a = pair();
    setKeys({ JWT_PUBLIC_JWKS: JSON.stringify({ keys: [await exportJWK(a.privateKey)] }) });
    await expect(verifyAccessToken(`${b64({ alg: 'RS256', kid: 'x' })}.${b64({})}.x`)).rejects.toThrow(/privat/);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    setKeys({ JWT_PUBLIC_JWKS: JSON.stringify({ keys: [await exportJWK(ec.publicKey)] }) });
    await expect(verifyAccessToken(`${b64({ alg: 'RS256', kid: 'x' })}.${b64({})}.x`)).rejects.toThrow(/RSA/);
    const small = pair(1024);
    setKeys({ JWT_PUBLIC_JWKS: JSON.stringify({ keys: [await exportJWK(small.publicKey)] }) });
    await expect(verifyAccessToken(`${b64({ alg: 'RS256', kid: 'x' })}.${b64({})}.x`)).rejects.toThrow(/2048/);
  });

  it('kunci dev otomatis stabil antar-pemuatan (berkas storage/ di-gitignore)', async () => {
    setKeys({});
    const k1 = publicJwks().keys[0].kid;
    resetJwtKeysForTests();
    expect(publicJwks().keys[0].kid).toBe(k1);
    // dan RS256 jalan di dev tanpa konfigurasi
    process.env.JWT_SIGN_ALG = 'RS256';
    expect((await verifyAccessToken(await signAccessToken(user, ACCESS_TOKEN_TTL_SEC))).sub).toBe(user.sub);
  });
});
