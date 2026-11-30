// Bug-hunt #12: tiket gratis (kategori Rp 0) tidak bisa dipesan (422). Order total 0 kini langsung PAID tanpa payment
// gateway/finance, tiket terbit, kuota & batas per akun tetap berlaku, refund (event batal) selesai lokal tanpa finance.
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const finance = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  callService: vi.fn(async () => {
    finance.calls++;
    return { id: '0190a000-0000-7000-8000-00000000ffff', amount: 1, status: 'PENDING' };
  }),
}));

import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';
import { refundCancelledOrders } from './shared.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const EV = '0190a000-0000-7000-8000-0000000e0001';
const FREE = '0190a000-0000-7000-8000-0000000e0002';
const PAID = '0190a000-0000-7000-8000-0000000e0003';
const U1 = '0190a000-0000-7000-8000-0000000e0011';
const U2 = '0190a000-0000-7000-8000-0000000e0012';

describe.skipIf(!PG_URL)('ticketing: order tiket gratis (Postgres asli)', () => {
  const schema = `tf_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 3, options: `-c search_path=${schema},public` });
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
    const start = new Date(Date.now() + 7 * 86400_000);
    await pool.query(
      `INSERT INTO events (id, slug, org_id, title, city, venue_name, starts_at, ends_at, status, created_by)
       VALUES ($1,'gratis-e2e',$2,'Showcase Gratis','Bandung','Aula',$3,$4,'PUBLISHED',$2)`,
      [EV, U2, start, new Date(start.getTime() + 3 * 3600_000)],
    );
    await pool.query(`INSERT INTO ticket_types (id, event_id, name, price, quota, max_per_account) VALUES ($1,$2,'Gratis',0,3,2), ($3,$2,'VIP',50000,10,4)`, [FREE, EV, PAID]);
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const order = async (user: string, qty: number, key: string, type = FREE) =>
    app.inject({
      method: 'POST',
      url: '/v1/ticketing/orders',
      headers: { ...(await authAs({ sub: user, name: 'Raka' })), 'idempotency-key': key },
      payload: { event_id: EV, items: [{ ticket_type_id: type, quantity: qty }] },
    });
  const tt = async () => (await pool.query(`SELECT sold, reserved FROM ticket_types WHERE id = $1`, [FREE])).rows[0];

  it('order Rp 0 → 201 PAID tanpa invoice/finance, tiket terbit, kuota terjual, event order.paid', async () => {
    const r = await order(U1, 2, 'free-1');
    expect(r.statusCode).toBe(201);
    expect(r.json().invoice).toBeNull();
    expect(r.json().order).toMatchObject({ status: 'PAID', total: 0, invoice_id: null });
    expect(finance.calls).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM tickets WHERE order_id = $1 AND status = 'VALID'`, [r.json().order.id])).rows[0].n).toBe(2);
    expect(await tt()).toEqual({ sold: 2, reserved: 0 });
    const ev = (await pool.query(`SELECT payload FROM outbox WHERE topic = 'ticketing.order.paid'`)).rows;
    expect(ev.map((e) => e.payload)).toEqual([expect.objectContaining({ orderId: r.json().order.id, quantity: 2, amount: 0 })]);
  });

  it('Idempotency-Key sama → replay respons yang sama tanpa tiket tambahan', async () => {
    const r = await order(U1, 2, 'free-1');
    expect(r.statusCode).toBe(201);
    expect(r.headers['idempotent-replayed']).toBe('true');
    expect(await tt()).toEqual({ sold: 2, reserved: 0 });
  });

  it('batas per akun berlaku seperti berbayar (422); kuota habis → 409', async () => {
    expect((await order(U1, 1, 'free-2')).statusCode).toBe(422);
    expect((await order(U2, 2, 'free-3')).statusCode).toBe(409); // sisa kuota 1
    expect((await order(U2, 1, 'free-4')).statusCode).toBe(201);
    expect(await tt()).toEqual({ sold: 3, reserved: 0 });
  });

  it('kategori berbayar tetap lewat finance (invoice)', async () => {
    const r = await order(U2, 1, 'paid-1', PAID);
    expect(r.statusCode).toBe(201);
    expect(r.json().order.status).toBe('RESERVED');
    expect(finance.calls).toBe(1);
  });

  it('event batal → order gratis REFUNDED/COMPLETED Rp 0 lokal, tiket dibatalkan, tanpa refund_requested ke finance', async () => {
    await pool.query(`UPDATE events SET status = 'CANCELLED' WHERE id = $1`, [EV]);
    const n = await db.tx((tx) => refundCancelledOrders(tx, EV, 10));
    expect(n).toBe(2);
    const rows = (await pool.query(`SELECT status, refund_status, refund_amount FROM orders WHERE total = 0 ORDER BY created_at`)).rows;
    expect(rows).toEqual([
      { status: 'REFUNDED', refund_status: 'COMPLETED', refund_amount: 0 },
      { status: 'REFUNDED', refund_status: 'COMPLETED', refund_amount: 0 },
    ]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM tickets WHERE status = 'VALID' AND ticket_type_id = $1`, [FREE])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE topic = 'ticketing.order.refund_requested'`)).rows[0].n).toBe(0);
    expect(await tt()).toEqual({ sold: 0, reserved: 0 });
  });
});
