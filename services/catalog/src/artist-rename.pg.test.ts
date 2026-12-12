// Ubah nama artis (Postgres ASLI, RAVE_PG_TEST_URL): anggota langsung org artis ber-KYC; artis belum terverifikasi langsung
// berlaku, artis terverifikasi lewat tinjauan admin (qc.review); slug tidak pernah berubah; manajer/VIEWER/tanpa KYC ditolak.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { studioRoutes } from './studio.js';
import { adminRoutes } from './admin.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('catalog: ubah nama artis (Postgres asli)', () => {
  const schema = `ar_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const PLAIN = uuidv7(); // artis belum terverifikasi
  const VERIF = uuidv7(); // artis berlencana terverifikasi
  const ORG_P = uuidv7();
  const ORG_V = uuidv7();
  const H: Record<string, Record<string, string>> = {};
  const call = async (h: Record<string, string>, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: h, payload: payload as any });
    return { status: r.statusCode, body: r.json() as any };
  };
  const artist = async (id: string) => (await pool.query(`SELECT name, slug, pending_name, name_review_note FROM artists WHERE id = $1`, [id])).rows[0];
  const events = async (topic: string, key: string) => (await pool.query(`SELECT payload FROM outbox WHERE topic = $1 AND key = $2 ORDER BY id`, [topic, key])).rows.map((r) => r.payload);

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
    await pool.query(`INSERT INTO artists (id, org_id, slug, name, verified) VALUES ($1,$2,'band-polos','Band Polos',false), ($3,$4,'band-resmi','Band Resmi',true)`, [PLAIN, ORG_P, VERIF, ORG_V]);
    app = await testApp(async (a) => {
      const ctx = { db, name: 'catalog' } as unknown as ServiceContext;
      await studioRoutes(a, ctx);
      await adminRoutes(a, ctx);
    });
    const member = (artistId: string, orgId: string, role: 'OWNER' | 'MEMBER' | 'VIEWER', direct = true) => ({ id: orgId, type: 'ARTIST' as const, role, artistId, artist_id: artistId, direct });
    H.owner = await authAs({ sub: uuidv7(), roles: ['artist'], kyc: true, orgs: [member(PLAIN, ORG_P, 'OWNER'), member(VERIF, ORG_V, 'MEMBER')] });
    H.noKyc = await authAs({ sub: uuidv7(), roles: ['artist'], kyc: false, orgs: [member(PLAIN, ORG_P, 'OWNER')] });
    H.viewer = await authAs({ sub: uuidv7(), roles: ['artist'], kyc: true, orgs: [member(PLAIN, ORG_P, 'VIEWER')] });
    H.manager = await authAs({ sub: uuidv7(), roles: ['manager'], kyc: true, orgs: [member(PLAIN, ORG_P, 'OWNER', false)] });
    H.qc = await authAs({ sub: uuidv7(), roles: ['admin'], admin_role: 'CONTENT_QC' });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('status GET: boleh/tidak & alasannya', async () => {
    expect((await call(H.owner, 'GET', `/v1/studio/artists/${PLAIN}/name`)).body).toMatchObject({ name: 'Band Polos', verified: false, can_rename: true, blocked_reason: null });
    expect((await call(H.noKyc, 'GET', `/v1/studio/artists/${PLAIN}/name`)).body).toMatchObject({ can_rename: false, blocked_reason: 'kyc' });
    expect((await call(H.manager, 'GET', `/v1/studio/artists/${PLAIN}/name`)).body).toMatchObject({ can_rename: false, blocked_reason: 'role' });
  });

  it('tanpa KYC, VIEWER, dan manajer (akses lewat manajemen) ditolak 403; nama tetap', async () => {
    for (const h of [H.noKyc, H.viewer, H.manager]) expect((await call(h, 'PUT', `/v1/studio/artists/${PLAIN}/name`, { name: 'Band Baru' })).status).toBe(403);
    expect((await artist(PLAIN)).name).toBe('Band Polos');
  });

  it('validasi: nama sama 400, terlalu pendek / karakter tak terlihat 422', async () => {
    expect((await call(H.owner, 'PUT', `/v1/studio/artists/${PLAIN}/name`, { name: ' Band  Polos ' })).status).toBe(400);
    expect((await call(H.owner, 'PUT', `/v1/studio/artists/${PLAIN}/name`, { name: 'B' })).status).toBe(422);
    expect((await call(H.owner, 'PUT', `/v1/studio/artists/${PLAIN}/name`, { name: 'Band​Resmi' })).status).toBe(422);
  });

  it('artis belum terverifikasi: langsung berlaku, slug tetap, event upserted membawa nama baru', async () => {
    const r = await call(H.owner, 'PUT', `/v1/studio/artists/${PLAIN}/name`, { name: 'Band Polos Sekali' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'APPLIED', name: 'Band Polos Sekali' });
    expect(await artist(PLAIN)).toMatchObject({ name: 'Band Polos Sekali', slug: 'band-polos', pending_name: null });
    expect((await events('catalog.artist.upserted', PLAIN)).at(-1)).toMatchObject({ name: 'Band Polos Sekali', slug: 'band-polos' });
  });

  it('artis terverifikasi: jadi pengajuan; nama tayang tidak berubah sampai admin menyetujui', async () => {
    const r = await call(H.owner, 'PUT', `/v1/studio/artists/${VERIF}/name`, { name: 'Band Resmi Baru' });
    expect(r.body).toEqual({ status: 'PENDING', pending_name: 'Band Resmi Baru' });
    expect(await artist(VERIF)).toMatchObject({ name: 'Band Resmi', pending_name: 'Band Resmi Baru' });
    expect(await events('catalog.artist.upserted', VERIF)).toHaveLength(0);
    // Artis tak bisa memutus sendiri: endpoint admin butuh qc.review.
    expect((await call(H.owner, 'POST', `/v1/admin/qc/artist-names/${VERIF}/decision`, { approve: true })).status).toBe(403);
    const q = await call(H.qc, 'GET', '/v1/admin/qc/artist-names');
    expect(q.body.data).toEqual([expect.objectContaining({ artist_id: VERIF, current_name: 'Band Resmi', pending_name: 'Band Resmi Baru', slug: 'band-resmi' })]);
  });

  it('admin menolak (alasan wajib) → catatan tersimpan, nama lama tetap; batal tanpa pengajuan 409', async () => {
    expect((await call(H.qc, 'POST', `/v1/admin/qc/artist-names/${VERIF}/decision`, { approve: false })).status).toBe(400);
    const r = await call(H.qc, 'POST', `/v1/admin/qc/artist-names/${VERIF}/decision`, { approve: false, reason: 'Mirip nama artis lain' });
    expect(r.status).toBe(200);
    expect(await artist(VERIF)).toMatchObject({ name: 'Band Resmi', pending_name: null, name_review_note: 'Mirip nama artis lain' });
    expect((await events('catalog.artist.name_reviewed', VERIF)).at(-1)).toMatchObject({ approved: false, name: 'Band Resmi', pendingName: 'Band Resmi Baru' });
    expect((await call(H.owner, 'DELETE', `/v1/studio/artists/${VERIF}/name`)).status).toBe(409);
  });

  it('pengajuan ulang bisa dibatalkan pemohon', async () => {
    await call(H.owner, 'PUT', `/v1/studio/artists/${VERIF}/name`, { name: 'Nama Sementara' });
    expect((await call(H.owner, 'DELETE', `/v1/studio/artists/${VERIF}/name`)).status).toBe(200);
    expect((await artist(VERIF)).pending_name).toBeNull();
  });

  it('admin menyetujui → nama berubah, slug tetap, event upserted & name_reviewed', async () => {
    await call(H.owner, 'PUT', `/v1/studio/artists/${VERIF}/name`, { name: 'Band Resmi Baru' });
    const r = await call(H.qc, 'POST', `/v1/admin/qc/artist-names/${VERIF}/decision`, { approve: true });
    expect(r.body).toMatchObject({ approved: true, name: 'Band Resmi Baru' });
    expect(await artist(VERIF)).toMatchObject({ name: 'Band Resmi Baru', slug: 'band-resmi', pending_name: null, name_review_note: null });
    expect((await events('catalog.artist.upserted', VERIF)).at(-1)).toMatchObject({ name: 'Band Resmi Baru', slug: 'band-resmi' });
    expect((await call(H.qc, 'POST', `/v1/admin/qc/artist-names/${VERIF}/decision`, { approve: true })).status).toBe(409);
  });
});
