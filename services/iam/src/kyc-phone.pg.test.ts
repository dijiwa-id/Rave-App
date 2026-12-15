// KYC: WhatsApp opsional (`kyc.require_phone`) terhadap Postgres ASLI (hanya bila RAVE_PG_TEST_URL diisi).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { verificationRoutes } from './verification.js';
import { missingVerifyKeys, requiredVerifyKeys } from './core.js';
import type { FastifyInstance } from 'fastify';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe('kunci KYC wajib', () => {
  it('bawaan: phone tidak wajib; require_phone=true → wajib', () => {
    settings.apply({ 'kyc.require_phone': false });
    expect(requiredVerifyKeys()).not.toContain('phone');
    const all = { full_name: true, birth_date: true, id_number: true, gender: true, bio: true, socials: true, avatar: true, city: true, email: true, phone: false };
    expect(missingVerifyKeys(all)).toEqual([]);
    settings.apply({ 'kyc.require_phone': true });
    expect(missingVerifyKeys(all)).toEqual(['phone']);
    settings.apply({ 'kyc.require_phone': false });
  });
});

describe.skipIf(!PG_URL)('KYC WhatsApp opsional — iam (Postgres asli)', () => {
  const schema = `kycphone_${process.pid}_${Date.now()}`;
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
    app = await testApp((a) => verificationRoutes(a, { db } as any));
  }, 60_000);
  afterAll(async () => {
    settings.apply({ 'kyc.require_phone': false });
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(() => settings.apply({ 'kyc.require_phone': false }));

  const mkUser = async (withPhone: boolean) => {
    const id = uuidv7();
    const email = `${id}@rave.test`;
    const phone = withPhone ? `+62812${String(Date.now()).slice(-8)}` : null;
    await pool.query(`INSERT INTO users (id, email, phone, display_name, full_name, birth_date, gender, bio, socials, avatar_url, city, id_number_enc, id_number_masked)
      VALUES ($1,$2,$3,'Uji','Uji Kyc Phone','1998-07-20','undisclosed','Pendengar setia skena indie lokal sejak SMA.',$4,'/a.jpg','Bandung','enc','************0001')`, [id, email, phone, JSON.stringify(['https://instagram.com/x'])]);
    await pool.query(`INSERT INTO identities (provider, subject, user_id) VALUES ('email',$1,$2)`, [email, id]);
    if (phone) await pool.query(`INSERT INTO identities (provider, subject, user_id) VALUES ('whatsapp',$1,$2)`, [phone, id]);
    return id;
  };
  const get = async (uid: string) => app.inject({ method: 'GET', url: '/v1/me/verification', headers: await authAs({ sub: uid }) });
  const submit = async (uid: string) => app.inject({ method: 'POST', url: '/v1/me/verification', headers: await authAs({ sub: uid }), payload: {} });

  it('require_phone=false: tanpa phone → required tanpa phone, complete, bisa diajukan & disetujui admin', async () => {
    const uid = await mkUser(false);
    const st = (await get(uid)).json();
    expect(st.checklist.phone).toBe(false);
    expect(st.required).not.toContain('phone');
    expect(st.required).toContain('email');
    expect(st.complete).toBe(true);
    const r = await submit(uid);
    expect(r.statusCode).toBe(200);
    const admin = uuidv7();
    const d = await app.inject({ method: 'POST', url: `/v1/admin/iam/verifications/${r.json().id}/decision`, headers: await authAs({ sub: admin, roles: ['admin'], admin_role: 'SUPER_ADMIN' }), payload: { approve: true } });
    expect(d.statusCode).toBe(200);
    expect((await pool.query(`SELECT verified_at FROM users WHERE id = $1`, [uid])).rows[0].verified_at).not.toBeNull();
  });

  it('require_phone=true: tanpa phone → 400 (perilaku lama); dengan phone → lolos', async () => {
    settings.apply({ 'kyc.require_phone': true });
    const uid = await mkUser(false);
    const st = (await get(uid)).json();
    expect(st.required).toContain('phone');
    expect(st.complete).toBe(false);
    expect((await submit(uid)).statusCode).toBe(400);
    const ok = await mkUser(true);
    expect((await get(ok)).json().complete).toBe(true);
    expect((await submit(ok)).statusCode).toBe(200);
  });

  it('require_phone=false: phone tetap terverifikasi di checklist bila ditautkan', async () => {
    const uid = await mkUser(true);
    const st = (await get(uid)).json();
    expect(st.checklist.phone).toBe(true);
    expect(st.complete).toBe(true);
  });

  it('admin menyetujui saat setting dinyalakan setelah pengajuan → ditolak 409 bila phone kosong', async () => {
    const uid = await mkUser(false);
    const r = await submit(uid);
    expect(r.statusCode).toBe(200);
    settings.apply({ 'kyc.require_phone': true });
    const d = await app.inject({ method: 'POST', url: `/v1/admin/iam/verifications/${r.json().id}/decision`, headers: await authAs({ sub: uuidv7(), roles: ['admin'], admin_role: 'SUPER_ADMIN' }), payload: { approve: true } });
    expect(d.statusCode).toBe(409);
  });
});
