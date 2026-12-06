// Timer booking: DP tidak dibayar sampai tenggat → CANCELLED_BY_PROMOTOR (Postgres ASLI, RAVE_PG_TEST_URL). Kalender bebas,
// event booking.cancelled tanpa dana hangus; DP sudah masuk / belum lewat tenggat+toleransi → tidak disentuh.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db } from '@rave/service-kit';
import { consumers } from './consumers.js';
import { bookingTimers, DP_GRACE_SECONDS } from './jobs.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('booking: timeout DP tidak dibayar (Postgres asli)', () => {
  const schema = `dpt_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const ARTIST = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  /** Booking SIGNED yang "ditandatangani" `agoSec` detik lalu. */
  async function signedBooking(agoSec: number, dpPaid = 0, eventDate = '2027-06-01') {
    const id = uuidv7();
    await pool.query(
      `INSERT INTO bookings (id, artist_id, promotor_org_id, promotor_user_id, status, event_name, event_date, start_time, duration_min, city, venue, capacity,
                             category, format, budget, agreed_fee, dp_paid)
       VALUES ($1,$2,$3,$4,'SIGNED','Pensi Uji',$5,'19:00',60,'Bandung','GOR',500,'pensi','full',10000000,10000000,$6)`,
      [id, ARTIST, uuidv7(), uuidv7(), eventDate, dpPaid],
    );
    await pool.query(`INSERT INTO booking_events (booking_id, from_status, to_status, actor, note, created_at) VALUES ($1,'CONTRACT_SENT','SIGNED','system','uji', now() - make_interval(secs => $2))`, [id, agoSec]);
    await pool.query(`INSERT INTO calendar_slots (id, artist_id, period, status, booking_id, note) VALUES ($1,$2, daterange($3::date,$3::date,'[]'),'BOOKED',$4,'uji')`, [uuidv7(), ARTIST, eventDate, id]);
    return id;
  }
  const run = () => bookingTimers.run({ db, log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } } as any);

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
    settings.apply({ 'booking.dp_due_hours': 72 });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('DP belum dibayar lewat tenggat+toleransi → batal oleh sistem, kalender bebas, event tanpa dana hangus', async () => {
    const id = await signedBooking(72 * 3600 + DP_GRACE_SECONDS + 60);
    await run();
    const b = await row(`SELECT status, cancellation FROM bookings WHERE id=$1`, [id]);
    expect(b.status).toBe('CANCELLED_BY_PROMOTOR');
    expect(b.cancellation.reason).toBe('DP tidak dibayar');
    expect(b.cancellation.toArtist).toBe(0);
    expect(await row(`SELECT 1 FROM calendar_slots WHERE booking_id=$1`, [id])).toBeUndefined();
    const ev = await row(`SELECT actor, note FROM booking_events WHERE booking_id=$1 AND to_status='CANCELLED_BY_PROMOTOR'`, [id]);
    expect(ev.actor).toBe('system');
    expect(ev.note).toMatch(/DP tidak dibayar/);
    const ob = await row(`SELECT payload FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id]);
    expect(ob.payload.party).toBe('promotor');
    expect(ob.payload.toArtist).toBe(0);
    expect(ob.payload.refundToPromotor).toBe(0);
  });

  it('masih dalam tenggat, dalam masa toleransi, atau DP sudah masuk → tidak disentuh', async () => {
    const fresh = await signedBooking(3600);
    const inGrace = await signedBooking(72 * 3600 + 60, 0, '2027-06-02');
    const paid = await signedBooking(200 * 3600, 5_000_000, '2027-06-03');
    await run();
    for (const id of [fresh, inGrace, paid]) expect((await row(`SELECT status FROM bookings WHERE id=$1`, [id])).status).toBe('SIGNED');
    expect(await row(`SELECT 1 FROM calendar_slots WHERE booking_id=$1`, [fresh])).toBeTruthy();
  });

  it('jalur utama: finance.payment.failed (invoice DP kedaluwarsa) → batal + booking.cancelled + cancellation terisi', async () => {
    const id = await signedBooking(3600, 0, '2027-06-05');
    const handler = consumers({ log: { warn: () => {}, info: () => {} } } as any)['finance.payment.failed']!;
    await db.tx((tx: any) => handler({ payload: { purpose: 'BOOKING_DP', referenceId: id } } as any, tx));
    const b = await row(`SELECT status, cancellation FROM bookings WHERE id=$1`, [id]);
    expect(b.status).toBe('CANCELLED_BY_PROMOTOR');
    expect(b.cancellation.reason).toBe('DP tidak dibayar');
    expect(await row(`SELECT 1 FROM calendar_slots WHERE booking_id=$1`, [id])).toBeUndefined();
    const ob = await row(`SELECT payload FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id]);
    expect(ob.payload.toArtist).toBe(0);
    // idempoten: event ganda tidak mengubah apa pun / tidak memicu event kedua
    await db.tx((tx: any) => handler({ payload: { purpose: 'BOOKING_DP', referenceId: id } } as any, tx));
    expect((await pool.query(`SELECT 1 FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id])).rowCount).toBe(1);
  });

  it('tenggat mengikuti pengaturan booking.dp_due_hours', async () => {
    settings.apply({ 'booking.dp_due_hours': 24 });
    try {
      const id = await signedBooking(24 * 3600 + DP_GRACE_SECONDS + 60, 0, '2027-06-04');
      await run();
      expect((await row(`SELECT status FROM bookings WHERE id=$1`, [id])).status).toBe('CANCELLED_BY_PROMOTOR');
    } finally {
      settings.apply({ 'booking.dp_due_hours': 72 });
    }
  });
});
