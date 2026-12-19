// Dasbor Super Admin (#120) — agregat iam terhadap Postgres ASLI (hanya bila RAVE_PG_TEST_URL diisi):
// k-anonimitas (sel kecil → "Lainnya"), tanpa PII di respons, DAU/WAU/MAU dari rotasi refresh token, otorisasi internal.
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INSIGHTS_K_MIN } from '@rave/domain/insights';
import { migrate, type Db } from '@rave/service-kit';
import { asService, authAs, testApp } from '@rave/service-kit/testing';
import { ageBucket, insightRoutes, refreshDailyActive } from './insights.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe('ageBucket', () => {
  it('batas kelompok umur', () => {
    expect([17, 18, 24, 25, 34, 35, 44, 45, 54, 55, 80].map(ageBucket)).toEqual(['<18', '18-24', '18-24', '25-34', '25-34', '35-44', '35-44', '45-54', '45-54', '55+', '55+']);
  });
});

describe.skipIf(!PG_URL)('insights — iam (Postgres asli)', () => {
  const schema = `insiam_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let db: Db;
  const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
  const addUsers = (n: number, o: { city?: string | null; gender?: string | null; birth?: string | null; locale?: string | null; provider?: string } = {}) =>
    q(
      `WITH u AS (INSERT INTO users (id, email, display_name, city, gender, birth_date, locale)
                  SELECT gen_random_uuid(), 'rahasia-' || md5(random()::text) || '@contoh.test', 'Nama Rahasia ' || g, $2, $3, $4::date, $5 FROM generate_series(1, $1) g RETURNING id)
       INSERT INTO identities (provider, subject, user_id) SELECT $6, 'subj-' || id, id FROM u`,
      [n, o.city ?? null, o.gender ?? null, o.birth ?? null, o.locale ?? null, o.provider ?? 'email'],
    );

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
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
    app = await testApp((a) => insightRoutes(a, { db } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(() => q(`TRUNCATE users, orgs, kyc_submissions, daily_active CASCADE`));

  const demo = async () => (await app.inject({ method: 'GET', url: '/internal/insights/demographics', headers: await asService() })).json();

  /** Semua residu/sel demografi harus 0, ≥ k, atau null — tidak boleh ada angka kecil yang dapat dikurangkan dari total. */
  const assertNoSmall = (body: any) => {
    const ok = (x: unknown) => x === null || x === 0 || (typeof x === 'number' && x >= INSIGHTS_K_MIN);
    expect(ok(body.provinces_other)).toBe(true);
    expect(ok(body.cities_other)).toBe(true);
    expect(ok(body.unknown)).toBe(true);
    for (const c of [...body.provinces, ...body.cities, body.age.cells, body.gender.cells, body.locale.cells, body.signup_method.cells, body.org_types].flat()) expect(ok(c.count), JSON.stringify(c)).toBe(true);
    for (const g of [body.age, body.gender, body.locale, body.signup_method]) expect(ok(g.other)).toBe(true);
    for (const h of body.heat) expect(h.weight).toBeGreaterThanOrEqual(INSIGHTS_K_MIN);
  };

  it('demografi: sel kecil + komplemen disuppresi; kunci kota kanonik; tanpa data pribadi', async () => {
    await addUsers(12, { city: 'Kota Bandung', gender: 'female', birth: '1998-05-05', locale: 'id' });
    await addUsers(10, { city: 'Bandung Jawa Barat', gender: 'male', birth: '1990-01-01', locale: 'id' }); // varian → kunci kanonik "bandung"
    await addUsers(14, { city: 'surabaya', locale: 'en', provider: 'google' });
    await addUsers(3, { city: 'Medan', gender: 'other', birth: '1970-01-01', locale: 'en' }); // < k
    await addUsers(2, { city: 'Palembang', gender: 'male' }); // < k
    await addUsers(4, { city: 'Lainnya' }); // tak dikenali → unknown
    await addUsers(5, { city: null });
    const body = await demo();
    expect(body.k).toBe(INSIGHTS_K_MIN);
    expect(body.users_total).toBe(50);
    // provinsi: Jabar 22 & Jatim 14 terlihat; Sumut 3 + Sumsel 2 = 5 (< k) dan unknown 9 (< k) dilebur → 14 → dibulatkan 15; unknown 0
    expect(body.provinces).toEqual([{ code: '32', name: 'Jawa Barat', count: 22 }, { code: '35', name: 'Jawa Timur', count: 14 }]);
    expect(body.provinces_other).toBe(15);
    expect(body.unknown).toBe(0);
    // kota: residu 5 < k → sel terlihat terkecil (surabaya 14) ikut dilebur → 19 → 20
    expect(body.cities).toEqual([{ key: 'bandung', label: 'Bandung', count: 22 }]);
    expect(body.cities_other).toBe(20);
    expect(body.heat).toEqual([{ lat: -6.91, lng: 107.61, weight: 22, label: 'Bandung' }]);
    expect(body.age.fill_rate).toBe(0.5);
    expect(body.age.other).toBe(15); // 1970 (3) + sel terkecil
    expect(body.gender.fill_rate).toBe(0.54);
    expect(body.gender.cells).toHaveLength(1);
    expect(body.gender.other).toBe(15);
    expect(body.signup_method.cells.map((c: any) => [c.key, c.count]).sort()).toEqual([['email', 36], ['google', 14]]);
    expect(body.locale.cells.map((c: any) => [c.key, c.count]).sort()).toEqual([['en', 17], ['id', 22], ['unset', 11]]);
    assertNoSmall(body);
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/rahasia|@contoh\.test|subj-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}|kota bandung|lainnya/i);
  });

  it('fill_rate null bila komplemen < k (tak dapat diturunkan dari total)', async () => {
    await addUsers(45, { city: 'Jakarta', gender: 'female', birth: '1995-01-01' });
    await addUsers(5, { city: 'Jakarta' }); // 5 tanpa gender/umur
    const body = await demo();
    expect(body.gender.fill_rate).toBeNull();
    expect(body.age.fill_rate).toBeNull();
    assertNoSmall(body);
  });

  it('teks bebas kota tidak pernah keluar & kota hanya nama provinsi tidak jadi sel kota', async () => {
    await addUsers(15, { city: 'Jl. Merdeka 5, rumah Pak Budi' });
    await addUsers(12, { city: 'Jawa Barat' });
    await addUsers(11, { city: 'jogja' });
    const body = await demo();
    expect(JSON.stringify(body)).not.toMatch(/merdeka|budi/i);
    expect(body.provinces.map((p: any) => p.code).sort()).toEqual(['32', '34']);
    expect(body.cities).toEqual([{ key: 'yogyakarta', label: 'Yogyakarta', count: 11 }]);
    expect(body.unknown).toBe(15);
  });

  it('heatmap: varian penulisan sekoordinat digabung sebelum ambang', async () => {
    await addUsers(6, { city: 'Jogja' });
    await addUsers(5, { city: 'Kota Yogyakarta' }); // 6+5 ≥ k setelah digabung
    await addUsers(10, { city: 'Semarang' });
    const body = await demo();
    expect(body.heat).toEqual([{ lat: -7.8, lng: 110.36, weight: 11, label: 'Yogyakarta' }, { lat: -6.97, lng: 110.42, weight: 10, label: 'Semarang' }]);
    assertNoSmall(body);
  });

  it('ambang tepat: sel = k tampil; residu gabungan ≥ k', async () => {
    await addUsers(INSIGHTS_K_MIN, { city: 'Surabaya' });
    await addUsers(INSIGHTS_K_MIN, { city: 'Makassar' });
    await addUsers(INSIGHTS_K_MIN - 1, { city: 'Medan' });
    await addUsers(1, { city: 'Palembang' });
    const body = await demo();
    expect(body.provinces.map((p: any) => p.code).sort()).toEqual(['35', '73']);
    expect(body.provinces_other).toBe(10);
    assertNoSmall(body);
  });

  it('seluruh pengguna < k → tidak ada angka kecil (other null)', async () => {
    await addUsers(3, { city: 'Medan' });
    const body = await demo();
    expect(body.provinces).toEqual([]);
    expect(body.provinces_other).toBeNull();
    expect(body.heat).toEqual([]);
  });

  it('org_types: hitungan kecil → null + below_k', async () => {
    for (let i = 0; i < 15; i++) await q(`INSERT INTO orgs (id, type, name, slug) VALUES (gen_random_uuid(), 'ARTIST', 'a' || $1::text, 'a-' || $1::text)`, [i]);
    for (let i = 0; i < 12; i++) await q(`INSERT INTO orgs (id, type, name, slug) VALUES (gen_random_uuid(), 'LABEL', 'l' || $1::text, 'l-' || $1::text)`, [i]);
    await q(`INSERT INTO orgs (id, type, name, slug) VALUES (gen_random_uuid(), 'VENUE', 'v', 'v-1')`);
    const body = await demo();
    // venue (1 < k) menyembunyikan juga label (12, sel terlihat terkecil) agar tidak dapat diturunkan dari total
    expect(body.org_types).toEqual([{ key: 'artist', count: 15 }, { key: 'label', count: null, below_k: true }, { key: 'venue', count: null, below_k: true }]);
  });

  it('by_role & premium.by_type: satu sel kecil tak bisa dibuka dengan mengurangkan sel terlihat', async () => {
    await addUsers(30, { city: 'Jakarta' });
    const ids = (await q(`SELECT id FROM users ORDER BY id`)).map((r) => r.id);
    const org = async (type: string, owner: string) => {
      const o = (await q(`INSERT INTO orgs (id, type, name, slug) VALUES (gen_random_uuid(), $1::text, 'o', 'o-' || md5(random()::text)) RETURNING id`, [type]))[0].id;
      await q(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [o, owner]);
    };
    for (let i = 0; i < 12; i++) await org('ARTIST', ids[i]); // 12 ≥ k
    for (let i = 12; i < 15; i++) await org('PROMOTOR', ids[i]); // 3 < k
    await q(`UPDATE users SET member_type = 'STUDENT' WHERE id = ANY($1::uuid[])`, [ids.slice(0, 3)]); // 3 < k
    await q(`UPDATE users SET member_type = 'INDIVIDUAL' WHERE id = ANY($1::uuid[])`, [ids.slice(3, 15)]); // 12 ≥ k
    const b = (await app.inject({ method: 'GET', url: '/internal/insights/summary', headers: await asService() })).json();
    expect(b.users.by_role.promotor).toBeNull();
    expect(b.users.by_role.artist).toBeNull(); // ikut disembunyikan: tersembunyi 3 < k membuka angka lewat total − sel
    expect(b.users.by_role.listener_only).toBe(15);
    expect(b.premium.active).toBe(15);
    expect(b.premium.by_type).toEqual({ STUDENT: null, INDIVIDUAL: null });
  });

  it('ambang tepat tanpa residu: tidak ada sel', async () => {
    const body = await demo();
    expect(body.users_total).toBe(0);
    assertNoSmall(body);
  });

  it('ringkasan: DAU/WAU/MAU dari refresh token, pengguna baru, peran, antrean; tanpa PII', async () => {
    await addUsers(6, { city: 'Jakarta' });
    const ids = (await q(`SELECT id FROM users ORDER BY id`)).map((r) => r.id);
    const tok = (user: string, ago: string) =>
      q(`INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at, created_at) VALUES (gen_random_uuid(), $1, gen_random_uuid(), md5(random()::text), now() + interval '30 days', now() - $2::interval)`, [user, ago]);
    await tok(ids[0], '1 hour');
    await tok(ids[0], '2 hours'); // pengguna sama → dihitung sekali
    await tok(ids[1], '3 days');
    await tok(ids[2], '20 days');
    await tok(ids[3], '40 days'); // di luar jendela MAU
    await q(`UPDATE users SET created_at = now() - interval '40 days' WHERE id = $1`, [ids[5]]);
    const org = (await q(`INSERT INTO orgs (id, type, name, slug) VALUES (gen_random_uuid(), 'PROMOTOR', 'Org Rahasia', 'org-rahasia') RETURNING id`))[0].id;
    await q(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [org, ids[0]]);
    await q(`UPDATE users SET member_type = 'INDIVIDUAL' WHERE id = $1`, [ids[1]]);
    await q(`UPDATE users SET member_type = 'STUDENT', member_until = now() - interval '1 day' WHERE id = $1`, [ids[2]]); // kedaluwarsa → tidak aktif
    const res = await app.inject({ method: 'GET', url: '/internal/insights/summary?range=7d', headers: await asService() });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect([b.active.dau, b.active.wau, b.active.mau]).toEqual([1, 2, 3]);
    expect(b.users.total).toBe(6);
    expect(b.users.new_in_range).toBe(5);
    expect(b.users.by_role.promotor).toBeNull(); // 1 < k
    expect(b.users.by_role.listener_only).toBeNull(); // 5 < k
    expect(b.users.by_role.admin).toBe(0);
    expect(b.premium).toEqual({ active: 1, by_type: { INDIVIDUAL: null } });
    expect(b.users.signups).toHaveLength(7);
    expect(b.users.signups.reduce((a: number, p: any) => a + p.value, 0)).toBe(5);
    expect(JSON.stringify(b)).not.toMatch(/rahasia|@contoh\.test/);
  });

  it('deret DAU dari daily_active: job idempoten, dimulai dari hari pertama tercatat (tanpa nol palsu)', async () => {
    await addUsers(3);
    const ids = (await q(`SELECT id FROM users ORDER BY id`)).map((r) => r.id);
    const tok = (user: string, ago: string) =>
      q(`INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at, created_at) VALUES (gen_random_uuid(), $1, gen_random_uuid(), md5(random()::text), now() + interval '30 days', now() - $2::interval)`, [user, ago]);
    await tok(ids[0], '1 minute');
    await tok(ids[0], '2 minutes');
    await tok(ids[1], '3 minutes');
    await refreshDailyActive(db);
    await refreshDailyActive(db); // idempoten
    await q(`INSERT INTO daily_active (day, users) VALUES ((now() AT TIME ZONE 'Asia/Jakarta')::date - 5, 7)`);
    const h = await asService();
    const get = async (r: string) => (await app.inject({ method: 'GET', url: `/internal/insights/summary?range=${r}`, headers: h })).json();
    const r7 = await get('7d');
    expect(r7.active.series).toHaveLength(6); // dari 5 hari lalu s.d. hari ini
    expect(r7.active.series[0].value).toBe(7);
    expect(r7.active.series.at(-1).value).toBe(2); // 2 pengguna unik hari ini (WIB) — kecuali lewat tengah malam WIB
    expect(r7.active.series_days).toBe(6);
    const r90 = await get('90d');
    expect(r90.active.series).toHaveLength(6); // riwayat belum ada sebelum 5 hari lalu → tidak diisi nol
    expect(r90.users.signups).toHaveLength(90);
    expect([r90.active.dau, r90.active.mau]).toEqual([2, 2]);
  });

  it('rentang tidak valid → 4xx; 30d bawaan; tanpa riwayat → deret aktif kosong', async () => {
    const h = await asService();
    expect((await app.inject({ method: 'GET', url: '/internal/insights/summary?range=1y', headers: h })).statusCode).toBeGreaterThanOrEqual(400);
    const r = (await app.inject({ method: 'GET', url: '/internal/insights/summary', headers: h })).json();
    expect(r.users.signups).toHaveLength(30);
    expect(r.active).toMatchObject({ series: [], series_days: 0 });
  });

  it('otorisasi: tanpa token 401; pengguna biasa & Super Admin 403 (khusus antar-service)', async () => {
    for (const url of ['/internal/insights/summary', '/internal/insights/demographics']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url, headers: await authAs({ sub: 'u1' }) })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url, headers: await authAs({ sub: 'sa', roles: ['admin', 'superadmin'], admin_role: 'SUPER_ADMIN' }) })).statusCode).toBe(403);
    }
  });
});
