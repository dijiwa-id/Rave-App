// Persetujuan S&K berversi (iam) terhadap Postgres ASLI (hanya bila RAVE_PG_TEST_URL diisi).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db } from '@rave/service-kit';
import { asService, authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';
import { adminRoutes } from './admin.js';
import { anonymizeUser, sha256 } from './core.js';
import type { FastifyInstance } from 'fastify';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('Persetujuan S&K berversi — iam (Postgres asli)', () => {
  const schema = `terms_${process.pid}_${Date.now()}`;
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
      await adminRoutes(a, { db } as any);
    });
  }, 60_000);
  afterAll(async () => {
    settings.apply({ 'legal.terms_version': '' });
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(() => settings.apply({ 'legal.terms_version': '1.0', 'general.registrations_open': true }));

  const otp = async (dest: string) => {
    await pool.query(`INSERT INTO otp_codes (destination, channel, code_hash, expires_at) VALUES ($1,'email',$2, now() + interval '5 minutes')`, [dest, sha256(`${dest}:123456`)]);
  };
  const login = (dest: string, extra: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/v1/auth/token', payload: { grant_type: 'otp', destination: dest, code: '123456', ...extra } });
  const events = async (id: string) => (await pool.query(`SELECT purpose, policy_version, granted FROM consent_events WHERE user_id=$1 AND purpose='terms' ORDER BY id`, [id])).rows;
  const me = async (id: string) => (await app.inject({ method: 'GET', url: '/v1/me', headers: await authAs({ sub: id }) })).json();

  it('registrasi tanpa versi / versi salah → 400 dan OTP tidak terpakai; versi benar → akun + event terms', async () => {
    const dest = `a${Date.now()}@rave.test`;
    await otp(dest);
    const rej = await login(dest);
    expect(rej.statusCode).toBe(400);
    expect(rej.json()).toMatchObject({ code: 'TERMS_REQUIRED', terms_version: '1.0' });
    // kode OTP TIDAK hangus: klien menampilkan centang lalu mengirim ulang kode yang sama
    const oc = (await pool.query(`SELECT consumed_at, attempts FROM otp_codes WHERE destination=$1`, [dest])).rows[0];
    expect(oc.consumed_at).toBeNull();
    expect(oc.attempts).toBe(1); // satu percobaan terpakai
    expect((await login(dest, { accept_terms_version: '0.9' })).statusCode).toBe(400);
    expect((await pool.query(`SELECT 1 FROM users WHERE email=$1`, [dest])).rowCount).toBe(0);
    const ok = await login(dest, { accept_terms_version: '1.0' });
    expect(ok.statusCode).toBe(200);
    const id = ok.json().user.id;
    expect(await events(id)).toEqual([{ purpose: 'terms', policy_version: '1.0', granted: true }]);
    const m = await me(id);
    expect(m).toMatchObject({ terms_version: '1.0', terms_accepted_version: '1.0', terms_reaccept_required: false });
  });

  it('S&K belum diwajibkan (versi kosong) → registrasi tanpa versi tetap diterima, tanpa flag', async () => {
    settings.apply({ 'legal.terms_version': '' });
    const dest = `b${Date.now()}@rave.test`;
    await otp(dest);
    const r = await login(dest);
    expect(r.statusCode).toBe(200);
    const m = await me(r.json().user.id);
    expect(m.terms_reaccept_required).toBe(false);
    expect(m.terms_version).toBeNull();
  });

  it('versi naik → flag perlu setuju ulang; accept mencatat event baru, idempoten, riwayat tetap utuh', async () => {
    const dest = `c${Date.now()}@rave.test`;
    await otp(dest);
    const id = (await login(dest, { accept_terms_version: '1.0' })).json().user.id;
    settings.apply({ 'legal.terms_version': '1.1' });
    expect(await me(id)).toMatchObject({ terms_version: '1.1', terms_accepted_version: '1.0', terms_reaccept_required: true });
    const h = await authAs({ sub: id });
    const bad = await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: h, payload: { version: '1.0' } });
    expect(bad.statusCode).toBe(400);
    const a1 = await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: h, payload: { version: '1.1' } });
    expect(a1.statusCode).toBe(200);
    expect(a1.json()).toMatchObject({ recorded: true, terms_reaccept_required: false, terms_accepted_version: '1.1' });
    const a2 = await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: h, payload: { version: '1.1' } });
    expect(a2.json().recorded).toBe(false);
    expect((await events(id)).map((e) => e.policy_version)).toEqual(['1.0', '1.1']);
  });

  it('accept tanpa token → 401; tanpa body versi → 400; versi tidak diwajibkan → 400', async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/me/terms/accept', payload: { version: '1.0' } })).statusCode).toBe(401);
    const id = uuidv7();
    await pool.query(`INSERT INTO users (id, email, display_name) VALUES ($1,$2,'U')`, [id, `${id}@rave.test`]);
    const h = await authAs({ sub: id });
    expect((await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: h, payload: {} })).statusCode).toBe(400);
    settings.apply({ 'legal.terms_version': '' });
    expect((await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: h, payload: { version: '1.0' } })).statusCode).toBe(400);
  });

  it('pengguna lama (tanpa riwayat) → flag true; klien lama tidak diblokir (login tanpa versi OK)', async () => {
    const dest = `d${Date.now()}@rave.test`;
    settings.apply({ 'legal.terms_version': '' });
    await otp(dest);
    const id = (await login(dest)).json().user.id;
    settings.apply({ 'legal.terms_version': '1.0' });
    await otp(dest);
    const r = await login(dest);
    expect(r.statusCode).toBe(200);
    expect(r.json().user.terms_reaccept_required).toBe(true);
    expect(await events(id)).toEqual([]);
  });

  it('consent_events append-only: UPDATE & DELETE ditolak trigger, INSERT tetap jalan', async () => {
    const dest = `e${Date.now()}@rave.test`;
    await otp(dest);
    const id = (await login(dest, { accept_terms_version: '1.0' })).json().user.id;
    await expect(pool.query(`UPDATE consent_events SET granted=false WHERE user_id=$1`, [id])).rejects.toMatchObject({ code: '23001' });
    await expect(pool.query(`DELETE FROM consent_events WHERE user_id=$1`, [id])).rejects.toMatchObject({ code: '23001' });
    await expect(pool.query(`TRUNCATE consent_events`)).rejects.toMatchObject({ code: '23001' });
    expect(await events(id)).toHaveLength(1);
  });

  it('hapus akun (anonymizeUser) tetap jalan dan riwayat consent bertahan', async () => {
    const dest = `f${Date.now()}@rave.test`;
    await otp(dest);
    const id = (await login(dest, { accept_terms_version: '1.0' })).json().user.id;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await anonymizeUser(c as any, id);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    expect((await pool.query(`SELECT deleted_at FROM users WHERE id=$1`, [id])).rows[0].deleted_at).not.toBeNull();
    expect(await events(id)).toHaveLength(1);
  });

  it('GET /internal/users/:id/terms: butuh token service; status sesuai persetujuan', async () => {
    const dest = `g${Date.now()}@rave.test`;
    settings.apply({ 'legal.terms_version': '' });
    await otp(dest);
    const id = (await login(dest)).json().user.id;
    const get = async (headers?: Record<string, string>) => app.inject({ method: 'GET', url: `/internal/users/${id}/terms`, headers: headers ?? (await asService()) });
    expect((await get(await authAs({ sub: id }))).statusCode).toBe(403);
    expect((await get()).json()).toEqual({ terms_version: null, accepted_version: null, accepted: true });
    settings.apply({ 'legal.terms_version': '1.0' });
    expect((await get()).json()).toEqual({ terms_version: '1.0', accepted_version: null, accepted: false });
    await app.inject({ method: 'POST', url: '/v1/me/terms/accept', headers: await authAs({ sub: id }), payload: { version: '1.0' } });
    expect((await get()).json()).toEqual({ terms_version: '1.0', accepted_version: '1.0', accepted: true });
    expect((await app.inject({ method: 'GET', url: `/internal/users/not-a-uuid/terms`, headers: await asService() })).statusCode).toBe(404);
  });
});
