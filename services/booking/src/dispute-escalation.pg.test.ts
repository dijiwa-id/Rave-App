// Timer booking: DP tidak dibayar sampai tenggat → CANCELLED_BY_PROMOTOR (Postgres ASLI, RAVE_PG_TEST_URL). Kalender bebas,
// event booking.cancelled tanpa dana hangus; DP sudah masuk / belum lewat tenggat+toleransi → tidak disentuh.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db } from '@rave/service-kit';
import { disputeEscalation } from './jobs.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('booking: eskalasi sengketa (Postgres asli)', () => {
  const schema = `esc_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const ARTIST = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  const run = () => disputeEscalation.run({ db, log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } } as any);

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
    settings.apply({ 'booking.dispute_escalation_days': 14 });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  async function disputed(ageDays: number, status: 'OPEN' | 'RESOLVED' = 'OPEN') {
    const id = uuidv7();
    await pool.query(
      `INSERT INTO bookings (id, artist_id, promotor_org_id, promotor_user_id, status, event_name, event_date, start_time, duration_min, city, venue, capacity,
                             category, format, budget, agreed_fee, dp_paid, prev_status)
       VALUES ($1,$2,$3,$4,'DISPUTED','Pensi Uji','2027-06-01','19:00',60,'Bandung','GOR',500,'pensi','full',10000000,10000000,5000000,'SHOW_DAY')`,
      [id, ARTIST, uuidv7(), uuidv7()],
    );
    const did = uuidv7();
    await pool.query(`INSERT INTO disputes (id, booking_id, by_party, author_id, reason, status, created_at) VALUES ($1,$2,'promotor','u','Artis tidak tampil',$3, now() - make_interval(days => $4))`, [did, id, status, ageDays]);
    return { id, did };
  }
  const events = async (did: string) => (await pool.query(`SELECT payload FROM outbox WHERE topic='booking.dispute.escalated' AND payload->>'disputeId'=$1`, [did])).rows;

  it('sengketa OPEN lewat 14 hari → dieskalasi: event + audit, status booking & dana tidak berubah', async () => {
    const { id, did } = await disputed(15);
    await run();
    const d = await row(`SELECT status, escalated_at FROM disputes WHERE id=$1`, [did]);
    expect(d.status).toBe('OPEN'); // tidak diputus otomatis
    expect(d.escalated_at).not.toBeNull();
    const b = await row(`SELECT status, agreed_fee, dp_paid, prev_status FROM bookings WHERE id=$1`, [id]);
    expect(b).toMatchObject({ status: 'DISPUTED', prev_status: 'SHOW_DAY' });
    expect(Number(b.agreed_fee)).toBe(10000000);
    expect(Number(b.dp_paid)).toBe(5000000);
    expect((await row(`SELECT count(*)::int n FROM booking_events WHERE booking_id=$1`, [id])).n).toBe(0);
    expect((await pool.query(`SELECT 1 FROM outbox WHERE key=$1 AND topic <> 'booking.dispute.escalated'`, [id])).rowCount).toBe(0); // tak ada event dana/refund/status
    const ev = await events(did);
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toMatchObject({ bookingId: id, disputeId: did, ageDays: 15, byParty: 'promotor', artistId: ARTIST });
    const a = await row(`SELECT data FROM audit_logs WHERE action='dispute.escalate' AND entity_id=$1`, [did]);
    expect(a.data.funds_unchanged).toBe(true);
  });

  it('sengketa baru (< tenggat) dan yang sudah RESOLVED tidak dieskalasi', async () => {
    const fresh = await disputed(13);
    const done = await disputed(40, 'RESOLVED');
    await run();
    expect((await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [fresh.did])).escalated_at).toBeNull();
    expect((await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [done.did])).escalated_at).toBeNull();
    expect(await events(fresh.did)).toHaveLength(0);
    expect(await events(done.did)).toHaveLength(0);
  });

  it('idempoten: dijalankan dua kali / paralel → satu event & satu audit, escalated_at tidak bergeser', async () => {
    const { did } = await disputed(20);
    await Promise.all([run(), run(), run()]);
    const first = (await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [did])).escalated_at;
    await run();
    expect((await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [did])).escalated_at).toEqual(first);
    expect(await events(did)).toHaveLength(1);
    expect((await row(`SELECT count(*)::int n FROM audit_logs WHERE action='dispute.escalate' AND entity_id=$1`, [did])).n).toBe(1);
  });

  it('tenggat mengikuti pengaturan booking.dispute_escalation_days', async () => {
    const { did } = await disputed(5);
    await run();
    expect((await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [did])).escalated_at).toBeNull();
    settings.apply({ 'booking.dispute_escalation_days': 3 });
    try {
      await run();
      expect((await row(`SELECT escalated_at FROM disputes WHERE id=$1`, [did])).escalated_at).not.toBeNull();
    } finally {
      settings.apply({ 'booking.dispute_escalation_days': 14 });
    }
  });
});
