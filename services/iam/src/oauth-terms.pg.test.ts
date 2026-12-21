// Persetujuan S&K berversi (iam) terhadap Postgres ASLI (hanya bila RAVE_PG_TEST_URL diisi).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateIntegration, migrate, settings, uuidv7, type Db } from '@rave/service-kit';
import { asService, authAs, testApp } from '@rave/service-kit/testing';
import { generateKeyPairSync, sign } from 'node:crypto';
import { routes } from './routes.js';
import { oauthRoutes } from './oauth.js';
import { sha256 } from './core.js';
import type { FastifyInstance } from 'fastify';

const PG_URL = process.env.RAVE_PG_TEST_URL;

// Timeout 30 dtk per tes/hook: tiap tes menjalankan beberapa alur OAuth + query; 5 dtk bawaan terlalu ketat di suite paralel berbeban.
describe.skipIf(!PG_URL)('S&K wajib-setuju sebelum akun dibuat lewat login sosial (#115, Postgres asli)', { timeout: 30_000 }, () => {
  const schema = `oauthterms_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let app: FastifyInstance;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    const db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: (c: pg.PoolClient) => Promise<unknown>) => {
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
    } as unknown as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    app = await testApp(async (a) => {
      await routes(a, { db } as any);
      await oauthRoutes(a, { db } as any);
    });
  }, 60_000);
  afterAll(async () => {
    settings.apply({ 'legal.terms_version': '' });
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(() => settings.apply({ 'legal.terms_version': '1.0', 'general.registrations_open': true }));


  const HOST = new URL(process.env.PUBLIC_WEB_URL || 'http://localhost:5173').host;
  const web = { host: HOST };
  const users = async (email: string) => (await pool.query(`SELECT id FROM users WHERE email=$1`, [email])).rows;
  const events = async (id: string) => (await pool.query(`SELECT purpose, policy_version, granted, channel, ip, user_agent FROM consent_events WHERE user_id=$1 AND purpose='terms' ORDER BY id`, [id])).rows;

  /** Alur web (provider dev) sampai callback; kembalikan URL redirect ke /login. */
  async function webFlow(email: string, accept?: string) {
    const s = await app.inject({ method: 'POST', url: '/v1/auth/oauth/dev/start', headers: web, payload: accept === undefined ? {} : { accept_terms_version: accept } });
    expect(s.statusCode).toBe(200);
    const cookie = String(s.headers['set-cookie']).split(';')[0]!;
    const state = new URL(s.json().url, 'http://x').searchParams.get('state')!;
    const a = await app.inject({ method: 'GET', url: `/v1/auth/oauth/dev/authorize?${new URLSearchParams({ email, name: 'Sosial', state })}` });
    const cb = await app.inject({ method: 'GET', url: a.headers.location as string, headers: { ...web, cookie } });
    expect(cb.statusCode).toBe(302);
    return new URL(cb.headers.location as string);
  }
  /** Alur aplikasi (provider dev): /app → start (konfirmasi) → callback → poll. */
  async function appFlow(email: string, accept?: string) {
    const l = await app.inject({ method: 'POST', url: '/v1/auth/oauth/dev/app', payload: { client: 'desktop', ...(accept === undefined ? {} : { accept_terms_version: accept }) } });
    expect(l.statusCode).toBe(200);
    const { start_path, poll_token } = l.json();
    const s = await app.inject({ method: 'GET', url: `${start_path}&confirm=1` });
    expect(s.statusCode).toBe(302);
    const state = new URL(s.headers.location as string, 'http://x').searchParams.get('state')!;
    const a = await app.inject({ method: 'GET', url: `/v1/auth/oauth/dev/authorize?${new URLSearchParams({ email, name: 'App', state })}` });
    await app.inject({ method: 'GET', url: a.headers.location as string });
    return app.inject({ method: 'POST', url: '/v1/auth/oauth/poll', payload: { poll_token } });
  }
  const exchange = (code: string) => app.inject({ method: 'POST', url: '/v1/auth/token', payload: { grant_type: 'oauth_code', code } });

  it('web: akun baru tanpa versi / versi salah → oauth_error=TERMS_REQUIRED, tidak ada user', async () => {
    for (const acc of [undefined, '0.9']) {
      const email = `w${Date.now()}${acc ?? 'x'}@rave.test`;
      const u = await webFlow(email, acc);
      expect(u.searchParams.get('oauth_error')).toBe('TERMS_REQUIRED');
      expect(u.searchParams.get('oauth_code')).toBeNull();
      expect(await users(email)).toHaveLength(0);
    }
  });

  it('web: versi benar → akun + persetujuan tercatat; akun lama masuk tanpa versi, tanpa event baru', async () => {
    const email = `w2${Date.now()}@rave.test`;
    const u = await webFlow(email, '1.0');
    const t = await exchange(u.searchParams.get('oauth_code')!);
    expect(t.statusCode).toBe(200);
    const id = t.json().user.id;
    expect(await events(id)).toMatchObject([{ purpose: 'terms', policy_version: '1.0', granted: true, channel: 'web:oauth:dev' }]);
    settings.apply({ 'legal.terms_version': '1.1' });
    const again = await webFlow(email);
    expect(again.searchParams.get('oauth_code')).toBeTruthy();
    expect(await events(id)).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: await authAs({ sub: id }) })).json().terms_reaccept_required).toBe(true);
  });

  it('web: versi aktif kosong → perilaku lama (akun dibuat, tanpa event)', async () => {
    settings.apply({ 'legal.terms_version': '' });
    const email = `w3${Date.now()}@rave.test`;
    expect((await webFlow(email)).searchParams.get('oauth_code')).toBeTruthy();
    expect(await events((await users(email))[0].id)).toHaveLength(0);
  });

  it('app: tanpa versi → poll 400 code TERMS_REQUIRED + terms_version, tanpa user; dengan versi → token + persetujuan', async () => {
    const e1 = `a${Date.now()}@rave.test`;
    const bad = await appFlow(e1);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'TERMS_REQUIRED', terms_version: '1.0' });
    expect(await users(e1)).toHaveLength(0);
    const ok = await appFlow(`a2${Date.now()}@rave.test`, '1.0');
    expect(ok.statusCode).toBe(200);
    expect(await events(ok.json().user.id)).toHaveLength(1);
  });

  it('app: versi tidak bisa diselundupkan lewat URL start (hanya dari POST /app)', async () => {
    const l = await app.inject({ method: 'POST', url: '/v1/auth/oauth/dev/app', payload: { client: 'mobile' } });
    const s = await app.inject({ method: 'GET', url: `${l.json().start_path}&confirm=1&accept_terms_version=1.0` });
    const state = new URL(s.headers.location as string, 'http://x').searchParams.get('state')!;
    const email = `a3${Date.now()}@rave.test`;
    const a = await app.inject({ method: 'GET', url: `/v1/auth/oauth/dev/authorize?${new URLSearchParams({ email, state })}` });
    await app.inject({ method: 'GET', url: a.headers.location as string });
    expect((await app.inject({ method: 'POST', url: '/v1/auth/oauth/poll', payload: { poll_token: l.json().poll_token } })).json().code).toBe('TERMS_REQUIRED');
    expect(await users(email)).toHaveLength(0);
  });

  it('web: accept_terms_version di QUERY GET /start diabaikan (tautan tidak bisa menyetujui atas nama korban)', async () => {
    const s = await app.inject({ method: 'GET', url: '/v1/auth/oauth/dev/start?accept_terms_version=1.0', headers: web });
    expect(s.statusCode).toBe(302);
    const cookie = String(s.headers['set-cookie']).split(';')[0]!;
    const state = new URL(s.headers.location as string, 'http://x').searchParams.get('state')!;
    const email = `q${Date.now()}@rave.test`;
    const a = await app.inject({ method: 'GET', url: `/v1/auth/oauth/dev/authorize?${new URLSearchParams({ email, state })}` });
    const cb = await app.inject({ method: 'GET', url: a.headers.location as string, headers: { ...web, cookie } });
    expect(new URL(cb.headers.location as string).searchParams.get('oauth_error')).toBe('TERMS_REQUIRED');
    expect(await users(email)).toHaveLength(0);
  });

  it('bukti persetujuan: ip & user_agent terisi (dipangkas), channel client:jalur', async () => {
    const l = await app.inject({ method: 'POST', url: '/v1/auth/oauth/dev/app', payload: { client: 'mobile', accept_terms_version: '1.0' } });
    const s = await app.inject({ method: 'GET', url: `${l.json().start_path}&confirm=1` });
    const state = new URL(s.headers.location as string, 'http://x').searchParams.get('state')!;
    const email = `ev${Date.now()}@rave.test`;
    const a = await app.inject({ method: 'GET', url: `/v1/auth/oauth/dev/authorize?${new URLSearchParams({ email, state })}` });
    await app.inject({ method: 'GET', url: a.headers.location as string, headers: { 'user-agent': 'U'.repeat(500), 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } });
    const t = await app.inject({ method: 'POST', url: '/v1/auth/oauth/poll', payload: { poll_token: l.json().poll_token } });
    const [ev] = await events(t.json().user.id);
    expect(ev).toMatchObject({ channel: 'mobile:oauth:dev', ip: '203.0.113.7' });
    expect(ev.user_agent).toHaveLength(300);
  });

  it('akun bayangan undangan (belum pernah login, tanpa persetujuan): login pertama = pendaftaran (OAuth & OTP)', async () => {
    const mk = async (email: string) => {
      const id = uuidv7();
      await pool.query(`INSERT INTO users (id, email, display_name) VALUES ($1,$2,'x')`, [id, email]);
      await pool.query(`INSERT INTO identities (provider, subject, user_id) VALUES ('email',$1,$2)`, [email, id]);
      return id;
    };
    // OAuth (tertaut lewat email terverifikasi)
    const e1 = `sh${Date.now()}@rave.test`;
    const id1 = await mk(e1);
    expect((await webFlow(e1)).searchParams.get('oauth_error')).toBe('TERMS_REQUIRED');
    expect(await events(id1)).toHaveLength(0);
    const ok = await webFlow(e1, '1.0');
    expect(ok.searchParams.get('oauth_code')).toBeTruthy();
    expect(await events(id1)).toMatchObject([{ channel: 'web:oauth:dev' }]);
    // OTP
    const e2 = `sh2${Date.now()}@rave.test`;
    const id2 = await mk(e2);
    await pool.query(`INSERT INTO otp_codes (destination, channel, code_hash, expires_at) VALUES ($1,'email',$2, now() + interval '5 minutes')`, [e2, sha256(`${e2}:123456`)]);
    const post = (extra: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: '/v1/auth/token', payload: { grant_type: 'otp', destination: e2, code: '123456', ...extra } });
    const rej = await post();
    expect(rej.statusCode).toBe(400);
    expect(rej.json().code).toBe('TERMS_REQUIRED');
    const row = (await pool.query(`SELECT attempts, consumed_at FROM otp_codes WHERE destination=$1`, [e2])).rows[0];
    expect(row.attempts).toBe(1); // percobaan terpakai, kode tidak hangus
    expect(row.consumed_at).toBeNull();
    expect((await post({ accept_terms_version: '1.0', client: 'desktop' })).statusCode).toBe(200);
    expect(await events(id2)).toMatchObject([{ channel: 'desktop:otp' }]);
    // login berikutnya (sudah pernah login) tanpa gerbang
    settings.apply({ 'legal.terms_version': '1.1' });
    expect((await webFlow(e1)).searchParams.get('oauth_code')).toBeTruthy();
  });

  describe('google native', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks = { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };
    const AUD = 'web.apps.googleusercontent.com';
    const idToken = (email: string, sub: string) => {
      const now = Math.floor(Date.now() / 1000);
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: AUD, sub, email, email_verified: true, name: 'G', iat: now, exp: now + 3600 })).toString('base64url');
      return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url')}`;
    };
    const native = (email: string, extra: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: '/v1/auth/oauth/google/native', payload: { id_token: idToken(email, `sub-${email}`), ...extra } });
    beforeAll(() => {
      process.env.GOOGLE_CLIENT_ID = AUD;
      invalidateIntegration('social');
      process.env.GOOGLE_CLIENT_SECRET = 'secret';
      vi.stubGlobal('fetch', async (u: unknown) => new Response(JSON.stringify(String(u).includes('googleapis.com') ? jwks : { integration: null }), { status: 200, headers: { 'cache-control': 'max-age=3600' } }));
    });
    afterAll(() => {
      vi.unstubAllGlobals();
      invalidateIntegration('social');
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
    });

    it('baru tanpa/salah versi → 400 TERMS_REQUIRED, tanpa user; benar → token + persetujuan; lama → login normal', async () => {
      const email = `g${Date.now()}@rave.test`;
      for (const extra of [{}, { accept_terms_version: '0.9' }]) {
        const r = await native(email, extra);
        expect(r.statusCode, r.body).toBe(400);
        expect(r.json()).toMatchObject({ code: 'TERMS_REQUIRED', terms_version: '1.0' });
      }
      expect(await users(email)).toHaveLength(0);
      const ok = await native(email, { accept_terms_version: '1.0' });
      expect(ok.statusCode).toBe(200);
      expect(await events(ok.json().user.id)).toMatchObject([{ channel: 'mobile:oauth:google' }]);
      expect((await native(email)).statusCode).toBe(200);
    });

    it('versi aktif kosong → perilaku lama', async () => {
      settings.apply({ 'legal.terms_version': '' });
      expect((await native(`g2${Date.now()}@rave.test`)).statusCode).toBe(200);
    });
  });
});
