// Bug-hunt #7: royalti lagu SPLIT_PENDING ditahan tanpa sinyal ke artis. Saat periode terbit, finance menerbitkan
// `finance.royalty.held` sekali per org artis (di transaksi penerbitan), dan statement detail memuat `held_tracks`.
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { publishPeriod } from './royalty.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const ORG_A = '0190a000-0000-7000-8000-00000000a001';
const ORG_B = '0190a000-0000-7000-8000-00000000b001';
const t = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe.skipIf(!PG_URL)('finance: sinyal royalti tertahan (Postgres asli)', () => {
  const schema = `rh_${process.pid}_${Date.now()}`;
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

  async function approvedPeriod(period: string, held: [string | null, number, string, number][]) {
    const total = held.reduce((a, h) => a + h[3], 0);
    await pool.query(
      `INSERT INTO royalty_periods (period, status, model, rightsholder_share_pct, publishing_share_pct, reserve_pct, withholding_pct, min_payable, hybrid_floor, rightsholder_pool, held)
       VALUES ($1, 'APPROVED', 'user_centric', 50, 10, 10, 2.5, 50000, 0, $2, $2)`,
      [period, total],
    );
    for (const [org, n, reason, amount] of held)
      await pool.query(
        `INSERT INTO royalty_tracks (period, track_id, title, artist_org_id, streams, listeners, premium, total, held_reason) VALUES ($1,$2,$3,$4,10,2,$5,$5,$6)`,
        [period, t(n), `Lagu ${n}`, org, amount, reason],
      );
  }
  const heldEvents = async () => (await pool.query(`SELECT key, payload FROM outbox WHERE topic = 'finance.royalty.held' ORDER BY key`)).rows;

  it('satu event per org artis berisi lagu tertahan; terbit ulang tidak menggandakan', async () => {
    await approvedPeriod('2026-09', [
      [ORG_A, 1, 'SPLIT_PENDING', 1000],
      [ORG_A, 2, 'SPLIT_PENDING', 2500],
      [ORG_B, 3, 'NO_RIGHTS', 700],
      [null, 4, 'NO_PAYEE', 300], // artis tanpa org → tidak ada penerima notifikasi
    ]);
    await publishPeriod(db, '2026-09', null);
    const ev = await heldEvents();
    expect(ev.map((e) => e.key)).toEqual([ORG_A, ORG_B]);
    expect(ev[0].payload).toEqual({
      period: '2026-09',
      orgId: ORG_A,
      count: 2,
      total: 3500,
      tracks: [
        { trackId: t(2), title: 'Lagu 2', reason: 'SPLIT_PENDING', total: 2500 },
        { trackId: t(1), title: 'Lagu 1', reason: 'SPLIT_PENDING', total: 1000 },
      ],
    });
    expect(ev[1].payload).toMatchObject({ orgId: ORG_B, count: 1, total: 700, tracks: [{ reason: 'NO_RIGHTS' }] });
    // Perhitungan & jurnal tidak berubah: beban pool = kredit tertahan.
    expect((await pool.query(`SELECT status FROM royalty_periods WHERE period='2026-09'`)).rows[0].status).toBe('PUBLISHED');

    await publishPeriod(db, '2026-09', null); // sudah PUBLISHED → no-op
    expect(await heldEvents()).toHaveLength(2);
  });

  it('periode tanpa lagu tertahan → tanpa event; tahanan periode lama tidak diumumkan ulang', async () => {
    await pool.query(`DELETE FROM outbox`);
    await pool.query(
      `INSERT INTO royalty_periods (period, status, model, rightsholder_share_pct, publishing_share_pct, reserve_pct, withholding_pct, min_payable, hybrid_floor)
       VALUES ('2026-10', 'APPROVED', 'user_centric', 50, 10, 10, 2.5, 50000, 0)`,
    );
    await publishPeriod(db, '2026-10', null);
    expect(await heldEvents()).toHaveLength(0);
  });
});
