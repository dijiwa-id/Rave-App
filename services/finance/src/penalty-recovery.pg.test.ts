// #11: denda pembatalan artis yang tidak tertagih penuh (saldo kurang) jadi piutang, lalu dilunasi otomatis dari
// pencairan off-air berikutnya milik artis itu (booking tertua dulu) — tidak menggantung selamanya.
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { collectArtistPenalty, recoverArtistPenalties } from './escrow.js';
import { C, creditBalance, D, payableAccount, post } from './ledger.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const ART = '0190a000-0000-7000-8000-00000000c001';
const PRO1 = '0190a000-0000-7000-8000-00000000c101';
const PRO2 = '0190a000-0000-7000-8000-00000000c102';

describe.skipIf(!PG_URL)('finance: pelunasan piutang denda artis (Postgres asli)', () => {
  const schema = `pr_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${schema},public` });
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

  const run = <T,>(fn: (c: pg.PoolClient) => Promise<T>) => db.tx(fn as any) as Promise<T>;
  const credit = (key: string, amount: number) =>
    run((c) => post(c as any, { key, kind: 'escrow.release', referenceId: key, description: 'uji', lines: [D('asset:escrow:test', amount), C(payableAccount(ART, 'offair'), amount)] }));
  const bal = (acct: string) => run((c) => creditBalance(c as any, acct));
  const receivable = () => run(async (c) => 0 - (await creditBalance(c as any, `asset:receivable:penalty:${ART}`)));

  it('denda dua booking: sebagian tertagih, sisanya piutang; tanpa saldo tidak ada yang berpindah', async () => {
    await credit('seed-1', 30_000);
    expect(await run((c) => collectArtistPenalty(c as any, { bookingId: 'bk-1', artistParty: ART, promotorOrgId: PRO1, amount: 100_000 }))).toEqual({ collected: 30_000, outstanding: 70_000 });
    expect(await run((c) => collectArtistPenalty(c as any, { bookingId: 'bk-2', artistParty: ART, promotorOrgId: PRO2, amount: 40_000 }))).toEqual({ collected: 0, outstanding: 40_000 });
    expect(await receivable()).toBe(110_000);
    expect(await run((c) => recoverArtistPenalties(c as any, ART, 'noop'))).toBe(0);
  });

  it('pencairan baru melunasi booking tertua dulu, sebanyak saldo tersedia, dan idempoten', async () => {
    await credit('rel-1', 80_000);
    expect(await run((c) => recoverArtistPenalties(c as any, ART, 'rel-1'))).toBe(80_000);
    expect(await bal(payableAccount(PRO1, 'offair'))).toBe(30_000 + 70_000);
    expect(await bal(payableAccount(PRO2, 'offair'))).toBe(10_000);
    expect(await bal(payableAccount(ART, 'offair'))).toBe(0);
    expect(await receivable()).toBe(30_000);
    expect(await run((c) => recoverArtistPenalties(c as any, ART, 'rel-1'))).toBe(0); // sumber sama: tidak dobel
  });

  it('pencairan berikutnya menuntaskan sisa; setelah lunas tidak ada pergerakan lagi', async () => {
    await credit('rel-2', 100_000);
    expect(await run((c) => recoverArtistPenalties(c as any, ART, 'rel-2'))).toBe(30_000);
    expect(await bal(payableAccount(PRO2, 'offair'))).toBe(40_000);
    expect(await bal(payableAccount(ART, 'offair'))).toBe(70_000);
    expect(await receivable()).toBe(0);
    expect(await bal(`liability:penalty_due:${PRO1}`)).toBe(0);
    expect(await bal(`liability:penalty_due:${PRO2}`)).toBe(0);
    await credit('rel-3', 5_000);
    expect(await run((c) => recoverArtistPenalties(c as any, ART, 'rel-3'))).toBe(0);
  });
});
