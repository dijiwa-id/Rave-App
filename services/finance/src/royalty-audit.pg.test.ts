// Jejak audit royalti (approve / reopen / publish) + sumber pesanan Premium lunas untuk atribusi royalti.
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type AuthUser, type Db } from '@rave/service-kit';
import { approvePeriod, publishPeriod, reopenPeriod } from './royalty.js';
import { premiumOrdersForPeriod } from './premium.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const ACTOR = '0190a000-0000-7000-8000-0000000000f1';
const CALC = '0190a000-0000-7000-8000-0000000000f2';

describe.skipIf(!PG_URL)('finance: audit royalti & pesanan Premium (Postgres asli)', () => {
  const schema = `ra_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const user = { sub: ACTOR, email: 'fin@example.test', name: 'Finance Dua', roles: ['admin'], permissions: ['royalty.manage'] } as unknown as AuthUser;
  const audits = async () => (await pool.query(`SELECT actor_id, action, entity_id, data, ip FROM audit_logs WHERE entity = 'royalty_period' ORDER BY id`)).rows;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${schema},public` });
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
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('approve → reopen → approve → publish tercatat di audit_logs dengan pelaku & IP; reopen menyimpan jejaknya di periode', async () => {
    await pool.query(
      `INSERT INTO royalty_periods (period, status, model, rightsholder_share_pct, publishing_share_pct, reserve_pct, withholding_pct, min_payable, hybrid_floor, computed_by, computed_by_name, computed_at)
       VALUES ('2026-08', 'DRAFT', 'user_centric', 50, 10, 10, 2.5, 50000, 0, $1, 'Finance Satu', now())`,
      [CALC],
    );
    await approvePeriod(db, '2026-08', user, '10.0.0.7');
    await reopenPeriod(db, '2026-08', user, '10.0.0.7');
    const p = (await pool.query(`SELECT status, reopened_by, reopened_by_name, reopen_count, approved_at FROM royalty_periods WHERE period='2026-08'`)).rows[0];
    expect(p).toMatchObject({ status: 'DRAFT', reopened_by: ACTOR, reopened_by_name: 'Finance Dua', reopen_count: 1, approved_at: null });
    await expect(reopenPeriod(db, '2026-08', user)).rejects.toThrow(/disetujui/); // bukan APPROVED → ditolak, tidak tercatat
    await approvePeriod(db, '2026-08', user, '10.0.0.7');
    await publishPeriod(db, '2026-08', ACTOR, '10.0.0.7');
    const a = await audits();
    expect(a.map((x) => x.action)).toEqual(['royalty.approve', 'royalty.reopen', 'royalty.approve', 'royalty.publish']);
    expect(a.every((x) => x.actor_id === ACTOR && x.entity_id === '2026-08' && x.ip === '10.0.0.7')).toBe(true);
    expect(a[1].data).toMatchObject({ reopen_count: 1, previously_approved_by: 'Finance Dua' });
  });

  it('premiumOrdersForPeriod: hanya pesanan LUNAS yang masanya beririsan dengan periode', async () => {
    const u = uuidv7();
    const ins = (status: string, start: string, end: string, dpp: number) =>
      pool.query(
        `INSERT INTO premium_orders (id, user_id, kind, plan, cycle, status, list_price, total, dpp, ppn, ppn_pct, period_start, period_end)
         VALUES ($1,$2,'NEW','INDIVIDUAL','MONTHLY',$3,$4,$4,$5,$6,11,$7,$8)`,
        [uuidv7(), u, status, dpp + Math.round(dpp * 0.11), dpp, Math.round(dpp * 0.11), start, end],
      );
    await ins('PAID', '2026-10-31T17:00:00Z', '2026-11-30T17:00:00Z', 45_000); // periode 2026-11
    await ins('VOID', '2026-10-31T17:00:00Z', '2026-11-30T17:00:00Z', 45_000); // tidak lunas
    await ins('PAID', '2026-08-31T17:00:00Z', '2026-09-30T17:00:00Z', 45_000); // periode lain
    const rows = await premiumOrdersForPeriod(db, '2026-11');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: u, plan: 'INDIVIDUAL', dpp: 45_000 });
  });
});
