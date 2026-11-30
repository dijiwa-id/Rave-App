// Batas periode royalti tertutup (`closedThrough`, payload finance.royalty.period_published — issue #5) terhadap Postgres
// ASLI. Berjalan hanya bila RAVE_PG_TEST_URL diisi — membuat & menghapus schema acak.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { closedThrough } from './royalty.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('finance closedThrough (Postgres asli)', () => {
  const schema = `rc_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${schema},public` });
    const db: Db = {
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
    };
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const set = async (rows: [string, string][]) => {
    await pool.query(`DELETE FROM royalty_periods`);
    for (const [period, status] of rows)
      await pool.query(
        `INSERT INTO royalty_periods (period, status, model, rightsholder_share_pct, publishing_share_pct, reserve_pct, withholding_pct, min_payable, hybrid_floor)
         VALUES ($1, $2, 'user_centric', 50, 10, 10, 2.5, 50000, 0)`,
        [period, status],
      );
  };

  it('belum ada periode terbit → null', async () => {
    await set([]);
    expect(await closedThrough(pool)).toBeNull();
    await set([['2026-09', 'DRAFT']]);
    expect(await closedThrough(pool)).toBeNull();
  });

  it('periode terbit berurutan → yang terakhir', async () => {
    await set([['2026-08', 'PUBLISHED'], ['2026-09', 'PUBLISHED'], ['2026-10', 'APPROVED']]);
    expect(await closedThrough(pool)).toBe('2026-09');
  });

  it('periode terbit setelah periode yang masih DRAFT tidak dihitung tertutup', async () => {
    await set([['2026-07', 'PUBLISHED'], ['2026-08', 'DRAFT'], ['2026-09', 'PUBLISHED']]);
    expect(await closedThrough(pool)).toBe('2026-07');
  });
});
