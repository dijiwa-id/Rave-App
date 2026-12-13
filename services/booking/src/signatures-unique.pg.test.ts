// #76: indeks unik signatures(contract_id, signer_user_id) — satu akun hanya mewakili satu pihak per kontrak (Postgres ASLI).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Db } from '@rave/service-kit';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('booking: satu akun satu pihak per kontrak (Postgres asli)', () => {
  const schema = `sig_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const ARTIST = uuidv7();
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
    await pool.query(`INSERT INTO artists (id, name, slug) VALUES ($1,'Band Uji','band-uji')`, [ARTIST]);
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  async function contract() {
    const bid = uuidv7();
    await pool.query(
      `INSERT INTO bookings (id, artist_id, promotor_org_id, promotor_user_id, status, event_name, event_date, start_time, duration_min, city, venue, capacity,
                             category, format, budget)
       VALUES ($1,$2,$3,$4,'CONTRACT_SENT','Pensi Uji','2027-06-01','19:00',60,'Bandung','GOR',500,'pensi','full',10000000)`,
      [bid, ARTIST, uuidv7(), uuidv7()],
    );
    const kid = uuidv7();
    await pool.query(`INSERT INTO contracts (id, booking_id, template_version, body_markdown, sha256) VALUES ($1,$2,'v1','isi','abc')`, [kid, bid]);
    return kid;
  }
  const sign = (kid: string, party: string, user: string) =>
    pool.query(`INSERT INTO signatures (contract_id, party, signer_name, signer_user_id, provider_ref) VALUES ($1,$2,'Uji',$3,'ref')`, [kid, party, user]);

  it('akun yang sama tidak bisa menandatangani sebagai pihak kedua', async () => {
    const kid = await contract();
    const u = uuidv7();
    await sign(kid, 'promotor', u);
    await expect(sign(kid, 'management', u)).rejects.toMatchObject({ code: '23505', constraint: 'signatures_contract_signer_uniq' });
  });

  it('akun berbeda untuk pihak berbeda tetap boleh; akun sama di kontrak lain boleh', async () => {
    const k1 = await contract();
    const k2 = await contract();
    const u = uuidv7();
    await sign(k1, 'promotor', u);
    await sign(k1, 'management', uuidv7());
    await sign(k2, 'promotor', u);
    expect(Number((await row(`SELECT count(*) AS n FROM signatures WHERE contract_id IN ($1,$2)`, [k1, k2])).n)).toBe(3);
  });

  it('ON CONFLICT DO NOTHING pada jalur aplikasi menelan pelanggaran tanpa menulis baris', async () => {
    const kid = await contract();
    const u = uuidv7();
    await sign(kid, 'promotor', u);
    const r = await pool.query(
      `INSERT INTO signatures (contract_id, party, signer_name, signer_user_id, provider_ref) VALUES ($1,'management','Uji',$2,'ref') ON CONFLICT DO NOTHING`, [kid, u]);
    expect(r.rowCount).toBe(0);
  });
});
