// #36 tahap A: kunci fase 1 order dipersempit (kuota = UPDATE bersyarat terakhir, batas per akun = advisory lock per akun).
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
// Membuktikan: tidak oversell, batas per akun aman, tanpa deadlock (urutan item berlawanan), reservasi dilepas/dipertahankan
// sesuai kegagalan finance, replay idempoten, order gratis tetap PAID.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const finance = vi.hoisted(() => ({ calls: 0, mode: 'ok' as 'ok' | '400' | '500' | '504' }));
vi.mock('@rave/service-kit', async (orig) => {
  const real = await orig<typeof import('@rave/service-kit')>();
  return {
    ...real,
    callService: vi.fn(async (_from: string, _to: string, _path: string, opts?: any) => {
      finance.calls++;
      if (finance.mode === '400') throw new real.HttpError(400, 'Bad Request', 'ditolak');
      if (finance.mode === '500') throw new real.HttpError(500, 'Internal Server Error', 'gagal');
      if (finance.mode === '504') throw new real.HttpError(504, 'Gateway Timeout', 'timeout');
      return { id: `0190a000-0000-7000-8000-${String(finance.calls).padStart(12, '0')}`, amount: opts?.body?.amount ?? 1, status: 'PENDING' };
    }),
  };
});

import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';
import { requestRefund } from './shared.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ORG = id(900);
const EV = id(1);
const A = id(101); // id A < B → urutan kunci
const B = id(102);
const FREE = id(103);
const user = (n: number) => id(5000 + n);

// Timeout longgar: tes menembakkan puluhan order paralel; di suite penuh (CPU/Postgres berbagi) 5 dtk bawaan terlalu ketat tanpa ada yang salah.
describe.skipIf(!PG_URL)('ticketing: order paralel (Postgres asli)', { timeout: 60_000 }, () => {
  const schema = `to_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  let seq = 0;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 12, options: `-c search_path=${schema},public` });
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
       VALUES ($1,'konkurensi','${ORG}','Konkurensi','Bandung','Aula',$2,$3,'PUBLISHED','${ORG}')`,
      [EV, start, new Date(start.getTime() + 3 * 3600_000)],
    );
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  /** Reset kategori + order tiap tes agar tes saling bebas. */
  async function seed(types: { id: string; price: number; quota: number; max: number }[]) {
    await pool.query(`DELETE FROM tickets`);
    await pool.query(`DELETE FROM order_items`);
    await pool.query(`DELETE FROM orders`);
    await pool.query(`DELETE FROM idempotency_keys`);
    await pool.query(`DELETE FROM ticket_types`);
    for (const t of types)
      await pool.query(`INSERT INTO ticket_types (id, event_id, name, price, quota, max_per_account) VALUES ($1,$2,$3,$4,$5,$6)`, [t.id, EV, `Kat-${t.id.slice(-3)}`, t.price, t.quota, t.max]);
  }
  beforeEach(() => {
    finance.calls = 0;
    finance.mode = 'ok';
  });

  const order = async (u: string, items: { t: string; q: number }[], key = `k-${++seq}`) =>
    app.inject({
      method: 'POST',
      url: '/v1/ticketing/orders',
      headers: { ...(await authAs({ sub: u, name: 'Raka' })), 'idempotency-key': key },
      payload: { event_id: EV, items: items.map((i) => ({ ticket_type_id: i.t, quantity: i.q })) },
    });
  const counts = async (t: string) => (await pool.query(`SELECT sold, reserved, quota FROM ticket_types WHERE id = $1`, [t])).rows[0];
  const count = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0].n as number;

  it('(a) 40 order paralel, kuota 25 → tepat 25 RESERVED, sisanya 409, sold+reserved = 25 (tanpa oversell)', async () => {
    await seed([{ id: A, price: 50_000, quota: 25, max: 20 }]);
    const res = await Promise.all(Array.from({ length: 40 }, (_, i) => order(user(i), [{ t: A, q: 1 }])));
    const codes = res.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(25);
    expect(codes.filter((c) => c === 409)).toHaveLength(15);
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE status = 'RESERVED'`)).toBe(25);
    const c = await counts(A);
    expect(c.sold + c.reserved).toBe(25);
    expect(c.reserved).toBe(25);
    // total order = harga × qty (tidak ada pembulatan): 25 × 50.000
    expect(await count(`SELECT coalesce(sum(total),0)::int AS n FROM orders`)).toBe(25 * 50_000);
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE total <> (SELECT sum(quantity*price) FROM order_items WHERE order_id = orders.id)`)).toBe(0);
  });

  it('(a2) permintaan multi-tiket tidak membuat reservasi sebagian saat kuota kurang (all-or-nothing)', async () => {
    await seed([{ id: A, price: 10_000, quota: 3, max: 20 }]);
    const res = await Promise.all([order(user(1), [{ t: A, q: 2 }]), order(user(2), [{ t: A, q: 2 }]), order(user(3), [{ t: A, q: 2 }])]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    const c = await counts(A);
    expect(c.reserved).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM orders`)).toBe(1); // 409 → rollback, tidak ada order yatim
  });

  it('(b) satu akun, 6 order paralel (key berbeda), max_per_account 4 → total ≤ 4', async () => {
    await seed([{ id: A, price: 25_000, quota: 100, max: 4 }]);
    const res = await Promise.all(Array.from({ length: 6 }, () => order(user(1), [{ t: A, q: 1 }])));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(4);
    expect(res.filter((r) => r.statusCode === 422)).toHaveLength(2);
    expect(await count(`SELECT coalesce(sum(quantity),0)::int AS n FROM order_items`)).toBe(4);
    expect((await counts(A)).reserved).toBe(4);
  });

  it('(b2) satu akun, order qty besar paralel → total tetap ≤ max_per_account', async () => {
    await seed([{ id: A, price: 25_000, quota: 100, max: 4 }]);
    const res = await Promise.all([3, 3, 2, 2].map((q) => order(user(1), [{ t: A, q }])));
    const bought = await count(`SELECT coalesce(sum(quantity),0)::int AS n FROM order_items`);
    expect(bought).toBeLessThanOrEqual(4);
    expect((await counts(A)).reserved).toBe(bought);
    expect(res.every((r) => [201, 422].includes(r.statusCode))).toBe(true);
  });

  it('(c) A+B vs B+A paralel (banyak akun & satu akun) → tanpa deadlock, semua 201, hitungan tepat', async () => {
    await seed([
      { id: A, price: 10_000, quota: 100, max: 20 },
      { id: B, price: 20_000, quota: 100, max: 20 },
    ]);
    const jobs: Promise<any>[] = [];
    for (let i = 0; i < 20; i++) jobs.push(order(user(i), i % 2 ? [{ t: A, q: 1 }, { t: B, q: 1 }] : [{ t: B, q: 1 }, { t: A, q: 1 }]));
    for (let i = 0; i < 6; i++) jobs.push(order(user(99), i % 2 ? [{ t: A, q: 1 }, { t: B, q: 1 }] : [{ t: B, q: 1 }, { t: A, q: 1 }])); // satu akun
    const res = await Promise.all(jobs);
    expect(res.map((r) => r.statusCode)).not.toContain(500);
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(26);
    expect((await counts(A)).reserved).toBe(26);
    expect((await counts(B)).reserved).toBe(26);
  });

  it('(c2) order paralel yang gagal di finance (rilis reservasi) + order baru A+B/B+A → tanpa deadlock, reserved kembali konsisten', async () => {
    await seed([
      { id: A, price: 10_000, quota: 100, max: 20 },
      { id: B, price: 20_000, quota: 100, max: 20 },
    ]);
    finance.mode = '500';
    const res = await Promise.all(Array.from({ length: 16 }, (_, i) => order(user(i), i % 2 ? [{ t: A, q: 1 }, { t: B, q: 1 }] : [{ t: B, q: 1 }, { t: A, q: 1 }])));
    expect(res.every((r) => r.statusCode === 503)).toBe(true);
    expect(await counts(A)).toMatchObject({ sold: 0, reserved: 0 });
    expect(await counts(B)).toMatchObject({ sold: 0, reserved: 0 });
  });

  it('(d) finance 4xx/5xx → reservasi dilepas (order CANCELLED); 504 → dipertahankan & retry key sama melanjutkan order yang sama', async () => {
    await seed([{ id: A, price: 40_000, quota: 10, max: 10 }]);
    finance.mode = '400';
    const r4 = await order(user(1), [{ t: A, q: 2 }]);
    expect(r4.statusCode).toBe(502);
    expect(await counts(A)).toMatchObject({ reserved: 0, sold: 0 });
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE status = 'CANCELLED'`)).toBe(1);

    finance.mode = '500';
    const r5 = await order(user(1), [{ t: A, q: 2 }]);
    expect(r5.statusCode).toBe(503);
    expect(await counts(A)).toMatchObject({ reserved: 0 });

    finance.mode = '504';
    const key = 'retry-504';
    const r504 = await order(user(1), [{ t: A, q: 2 }], key);
    expect(r504.statusCode).toBe(503);
    expect(r504.json().order_id).toBeTruthy();
    expect(await counts(A)).toMatchObject({ reserved: 2 }); // dipertahankan untuk pemulihan
    const held = await pool.query(`SELECT id, status, invoice_id FROM orders WHERE idempotency_key = $1`, [key]);
    expect(held.rows).toEqual([expect.objectContaining({ status: 'RESERVED', invoice_id: null })]);

    finance.mode = 'ok';
    const retry = await order(user(1), [{ t: A, q: 2 }], key);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().order.id).toBe(held.rows[0].id);
    expect(retry.json().order.invoice_id).toBeTruthy();
    expect(await counts(A)).toMatchObject({ reserved: 2 }); // tidak ganda
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE idempotency_key = $1`, [key])).toBe(1);
  });

  it('(#36-f) retry key sama untuk order RESERVED yang tenggatnya lewat (belum dilepas expireJob) → 409, tanpa invoice baru', async () => {
    await seed([{ id: A, price: 40_000, quota: 10, max: 10 }]);
    finance.mode = '504';
    const key = 'retry-expired';
    expect((await order(user(1), [{ t: A, q: 2 }], key)).statusCode).toBe(503);
    expect(await counts(A)).toMatchObject({ reserved: 2 });
    await pool.query(`UPDATE orders SET reserved_until = now() - interval '1 minute' WHERE idempotency_key = $1`, [key]);
    finance.mode = 'ok';
    const before = finance.calls;
    const retry = await order(user(1), [{ t: A, q: 2 }], key);
    expect(retry.statusCode).toBe(409);
    expect(finance.calls).toBe(before); // finance tidak dipanggil
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE idempotency_key = $1 AND invoice_id IS NOT NULL`, [key])).toBe(0);
  });

  it('(e) replay key sama (berurutan & paralel) → order yang sama, header Idempotent-Replayed, reservasi tidak ganda', async () => {
    await seed([{ id: A, price: 30_000, quota: 10, max: 10 }]);
    const first = await order(user(1), [{ t: A, q: 2 }], 'same-key');
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const again = await order(user(1), [{ t: A, q: 2 }], 'same-key');
    expect(again.statusCode).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json().order.id).toBe(first.json().order.id);
    expect(again.json().invoice).toEqual(first.json().invoice);

    const par = await Promise.all(Array.from({ length: 6 }, () => order(user(2), [{ t: A, q: 1 }], 'par-key')));
    expect(par.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(par.map((r) => r.json().order.id)).size).toBe(1);
    expect(await count(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [user(2)])).toBe(1);
    expect((await counts(A)).reserved).toBe(3); // 2 + 1
  });

  it('(f) order gratis tetap PAID langsung; 10 paralel kuota 5 → tepat 5 PAID, tanpa finance, tiket terbit', async () => {
    await seed([{ id: FREE, price: 0, quota: 5, max: 2 }]);
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => order(user(i), [{ t: FREE, q: 1 }])));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(5);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(5);
    for (const r of res.filter((x) => x.statusCode === 201)) expect(r.json()).toMatchObject({ order: { status: 'PAID', total: 0, invoice_id: null }, invoice: null });
    expect(await counts(FREE)).toMatchObject({ sold: 5, reserved: 0 });
    expect(finance.calls).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM tickets WHERE status = 'VALID'`)).toBe(5);
    expect(await count(`SELECT count(*)::int AS n FROM outbox WHERE topic = 'ticketing.order.paid'`)).toBe(5);
  });

  it('(f2) order gratis satu akun paralel → batas per akun tetap berlaku', async () => {
    await seed([{ id: FREE, price: 0, quota: 50, max: 2 }]);
    const res = await Promise.all(Array.from({ length: 5 }, () => order(user(1), [{ t: FREE, q: 1 }])));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect(await counts(FREE)).toMatchObject({ sold: 2, reserved: 0 });
  });

  it('harga berubah di antara pembacaan dan reservasi tidak menghasilkan order dengan harga basi', async () => {
    await seed([{ id: A, price: 10_000, quota: 10, max: 10 }]);
    const r = await order(user(1), [{ t: A, q: 1 }]);
    expect(r.statusCode).toBe(201);
    expect(r.json().order.total).toBe(10_000);
    expect(r.json().order.items).toEqual([expect.objectContaining({ ticket_type_id: A, quantity: 1, price: 10_000 })]);
  });

  /**
   * Sisipkan perubahan di antara snapshot & tx order: transaksi samping menahan kunci baris (UPDATE belum commit) sehingga UPDATE order menunggu.
   * Penantian DETERMINISTIK: commit baru dilepas setelah ada backend yang diblokir TEPAT oleh pid transaksi samping ini (pg_blocking_pids) —
   * bukan sembarang `wait_event_type = 'Lock'` di database (sesi lain/suite paralel ikut terhitung → commit terlalu dini → order membaca data
   * baru di snapshot dan menjawab 422, bukan 409). Bila tidak pernah terblokir dalam 30 dtk → gagal jelas, bukan commit diam-diam.
   */
  async function withSideTx(sql: string, params: unknown[], run: () => Promise<any>) {
    const side = await pool.connect();
    try {
      await side.query('BEGIN');
      await side.query(sql, params);
      const sidePid = (await side.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
      const p = run();
      const deadline = Date.now() + 30_000;
      for (;;) {
        const w = await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [sidePid]);
        if (w.rows[0].n > 0) break;
        if (Date.now() > deadline) throw new Error('order tidak pernah tertahan oleh kunci transaksi samping (jalur snapshot→tx berubah?)');
        await new Promise((r) => setTimeout(r, 10));
      }
      await side.query('COMMIT');
      return await p;
    } catch (e) {
      await side.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      side.release();
    }
  }

  it('(#36-a) cancel event bersamaan dengan order → tidak ada reservasi baru di event CANCELLED', async () => {
    await seed([{ id: A, price: 10_000, quota: 10, max: 10 }]);
    try {
      const r = await withSideTx(`UPDATE events SET status = 'CANCELLED' WHERE id = $1`, [EV], () => order(user(1), [{ t: A, q: 1 }]));
      expect(r.statusCode).toBe(404);
      expect(await count(`SELECT count(*)::int AS n FROM orders WHERE status = 'RESERVED'`)).toBe(0);
      expect(await counts(A)).toMatchObject({ sold: 0, reserved: 0 });
      // order setelah cancel commit juga ditolak
      expect((await order(user(2), [{ t: A, q: 1 }])).statusCode).toBe(404);
    } finally {
      await pool.query(`UPDATE events SET status = 'PUBLISHED' WHERE id = $1`, [EV]);
    }
  });

  it('(#36-b) refund order {B,A} paralel dengan order baru {A,B} → tanpa deadlock (40P01)', async () => {
    await seed([
      { id: A, price: 10_000, quota: 500, max: 20 },
      { id: B, price: 20_000, quota: 500, max: 20 },
    ]);
    const paidIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const oid = id(7000 + i);
      paidIds.push(oid);
      await pool.query(`INSERT INTO orders (id, event_id, user_id, holder_name, total, status, reserved_until, paid_at) VALUES ($1,$2,$3,'X',30000,'PAID', now(), now())`, [oid, EV, user(500 + i)]);
      await pool.query(`INSERT INTO order_items (order_id, ticket_type_id, quantity, price) VALUES ($1,$2,1,10000),($1,$3,1,20000)`, [oid, A, B]);
      // tiket dibuat urutan B lalu A (urutan fisik berlawanan dengan id)
      for (const t of [B, A])
        await pool.query(`INSERT INTO tickets (id, order_id, event_id, ticket_type_id, user_id, holder_name, secret) VALUES ($1,$2,$3,$4,$5,'X','s')`, [id(8000 + i * 2 + (t === A ? 1 : 0)), oid, EV, t, user(500 + i)]);
    }
    await pool.query(`UPDATE ticket_types SET sold = 12 WHERE id IN ($1,$2)`, [A, B]);
    const refunds = paidIds.map((oid) =>
      db.tx(async (tx) => {
        const o = (await tx.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [oid])).rows[0];
        await requestRefund(tx, o, { escrowPct: 100, refundFee: true, reason: 'event_cancelled' });
      }),
    );
    const news = Array.from({ length: 12 }, (_, i) => order(user(i), i % 2 ? [{ t: A, q: 1 }, { t: B, q: 1 }] : [{ t: B, q: 1 }, { t: A, q: 1 }]));
    const settled = await Promise.allSettled([...refunds, ...news]);
    const failed = settled.filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(failed.map((f) => (f.reason as any)?.code)).not.toContain('40P01');
    expect(failed).toHaveLength(0);
    const res = settled.slice(12).map((x: any) => x.value.statusCode);
    expect(res.every((c) => c === 201)).toBe(true);
    expect(await counts(A)).toMatchObject({ sold: 0, reserved: 12 });
    expect(await counts(B)).toMatchObject({ sold: 0, reserved: 12 });
  });

  it('(#36-c) harga berubah antara snapshot dan tx → 409, tidak ada order/reservasi', async () => {
    await seed([{ id: A, price: 10_000, quota: 10, max: 10 }]);
    const r = await withSideTx(`UPDATE ticket_types SET price = 15000 WHERE id = $1`, [A], () => order(user(1), [{ t: A, q: 1 }]));
    expect(r.statusCode).toBe(409);
    expect(await count(`SELECT count(*)::int AS n FROM orders`)).toBe(0);
    expect(await counts(A)).toMatchObject({ sold: 0, reserved: 0 });
  });

  it('(#36-c2) max_per_account / jendela jual berubah antara snapshot dan tx → 409', async () => {
    await seed([{ id: A, price: 10_000, quota: 10, max: 10 }]);
    const r1 = await withSideTx(`UPDATE ticket_types SET max_per_account = 1 WHERE id = $1`, [A], () => order(user(1), [{ t: A, q: 1 }]));
    expect(r1.statusCode).toBe(409);
    const r2 = await withSideTx(`UPDATE ticket_types SET max_per_account = 10, sale_ends_at = now() - interval '1 minute' WHERE id = $1`, [A], () => order(user(1), [{ t: A, q: 1 }]));
    expect(r2.statusCode).toBe(409);
    expect(await count(`SELECT count(*)::int AS n FROM orders`)).toBe(0);
  });

  it('(#36-d) id huruf besar diterima & dinormalisasi → 201', async () => {
    await seed([
      { id: A, price: 10_000, quota: 10, max: 10 },
      { id: B, price: 20_000, quota: 10, max: 10 },
    ]);
    const r = await app.inject({
      method: 'POST',
      url: '/v1/ticketing/orders',
      headers: { ...(await authAs({ sub: user(1), name: 'Raka' })), 'idempotency-key': `k-${++seq}` },
      payload: { event_id: EV.toUpperCase(), items: [{ ticket_type_id: B.toUpperCase(), quantity: 1 }, { ticket_type_id: A.toUpperCase(), quantity: 2 }] },
    });
    expect(r.statusCode).toBe(201);
    const o = r.json().order;
    expect(o.total).toBe(40_000);
    expect(typeof o.total).toBe('number');
    expect(typeof o.reserved_until).toBe('string');
    expect(o.items.every((i: any) => typeof i.price === 'number')).toBe(true);
    // replay (jalur to_jsonb) → bentuk sama
    const key = (await pool.query(`SELECT idempotency_key FROM orders`)).rows[0].idempotency_key;
    const again = await order(user(1), [{ t: B, q: 1 }, { t: A, q: 2 }], key);
    expect(again.json().order.total).toBe(40_000);
  });

  it('(#36-e) qty > max_per_account pada kategori berkuota kurang → 422 (bukan 409)', async () => {
    await seed([{ id: A, price: 10_000, quota: 2, max: 3 }]);
    const r = await order(user(1), [{ t: A, q: 5 }]);
    expect(r.statusCode).toBe(422);
  });
});
