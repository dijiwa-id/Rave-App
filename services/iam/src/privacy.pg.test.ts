// Persetujuan & riwayat consent (UU PDP) di iam terhadap Postgres ASLI (hanya bila RAVE_PG_TEST_URL diisi).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Client, type Db } from '@rave/service-kit';
import { anonymizeUser } from './core.js';
import { setConsent } from './privacy.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('Persetujuan & riwayat consent — iam (Postgres asli)', () => {
  const schema = `premi_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const tx = <T>(fn: (c: Client) => Promise<T>) => db.tx(fn);
  const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn) => {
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
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query(`TRUNCATE outbox`);
  });

  const mkUser = async () => {
    const id = uuidv7();
    await pool.query(`INSERT INTO users (id, email, display_name) VALUES ($1,$2,'U')`, [id, `${id}@rave.test`]);
    return id;
  };
  const history = async (id: string) => (await pool.query(`SELECT purpose, granted, channel FROM consent_events WHERE user_id=$1 ORDER BY id`, [id])).rows;

  it('setiap perubahan nyata tercatat di riwayat; pengulangan nilai sama tidak', async () => {
    const u = await mkUser();
    expect(await tx((c) => setConsent(c, u, 'ads', true))).toBe(true);
    expect(await tx((c) => setConsent(c, u, 'ads', true))).toBe(false);
    expect(await tx((c) => setConsent(c, u, 'ads', false))).toBe(true);
    expect(await tx((c) => setConsent(c, u, 'marketing', true))).toBe(true);
    expect(await history(u)).toEqual([
      { purpose: 'ads', granted: true, channel: 'app' },
      { purpose: 'ads', granted: false, channel: 'app' },
      { purpose: 'marketing', granted: true, channel: 'app' },
    ]);
    expect((await one(`SELECT granted FROM consents WHERE user_id=$1 AND purpose='ads'`, [u])).granted).toBe(false);
  });

  it('hapus akun menghapus status consent tetapi riwayat (bukti) tetap ada', async () => {
    const u = await mkUser();
    await tx((c) => setConsent(c, u, 'personalization', true));
    await tx((c) => anonymizeUser(c, u));
    expect(await one(`SELECT 1 AS x FROM consents WHERE user_id=$1`, [u])).toBeUndefined();
    expect(await history(u)).toHaveLength(1);
  });
});
