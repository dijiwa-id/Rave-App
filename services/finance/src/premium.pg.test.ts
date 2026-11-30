// Skenario uang RAVE Premium terhadap Postgres ASLI (schema acak; hanya bila RAVE_PG_TEST_URL diisi):
// jurnal DPP + PPN, webhook ganda/paralel, pembayaran tagihan yang sudah diganti, cermin masa dari iam (urutan event),
// pengambilalihan oleh admin, tagihan perpanjangan → tenggang → berakhir, penahanan paket Pelajar.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Client, type Db } from '@rave/service-kit';
import { processPgEvent } from './escrow.js';
import { createPremiumOrder, onMemberChanged, premiumRevenueForPeriod, stepPremium } from './premium.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DAY = 86_400_000;

describe.skipIf(!PG_URL)('RAVE Premium — finance (Postgres asli)', () => {
  const schema = `prem_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const tx = <T>(fn: (c: Client) => Promise<T>) => db.tx(fn);
  const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
  const all = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
  const outbox = (topic: string) => all(`SELECT payload FROM outbox WHERE topic=$1 ORDER BY id`, [topic]).then((r) => r.map((x) => x.payload));
  const pay = (invoiceId: string, amount: number, eventId = `evt_${uuidv7()}`) =>
    tx((c) => processPgEvent(c, 'sandbox', { event_id: eventId, intent_id: invoiceId, status: 'PAID', amount, paid_at: new Date().toISOString() }));
  const balanced = async () => {
    const r = await one(`SELECT coalesce(sum(amount) FILTER (WHERE side='DEBIT'),0)::bigint AS d, coalesce(sum(amount) FILTER (WHERE side='CREDIT'),0)::bigint AS c FROM ledger_entries`);
    return Number(r.d) === Number(r.c);
  };
  const newOrder = (userId: string, o: Partial<{ kind: 'NEW' | 'RENEWAL'; plan: 'INDIVIDUAL' | 'STUDENT' | 'DUO'; cycle: 'MONTHLY' | 'YEARLY'; dueAt: Date }> = {}) =>
    tx((c) => createPremiumOrder(c, { userId, kind: o.kind ?? 'NEW', plan: o.plan ?? 'INDIVIDUAL', cycle: o.cycle ?? 'MONTHLY', dueAt: o.dueAt ?? new Date(Date.now() + DAY) }));
  const memberEvent = (userId: string, payload: Record<string, unknown>, occurredAt = new Date()) => ({ id: uuidv7(), occurredAt: occurredAt.toISOString(), payload: { userId, memberType: 'INDIVIDUAL', premium: true, ...payload } });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn, opts?: { isolation?: string }) => {
        const c = await pool.connect();
        try {
          await c.query(opts?.isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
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
    await pool.query(`TRUNCATE premium_orders, premium_subscriptions, invoices, ledger_entries, ledger_transactions, pg_webhook_events, refunds, outbox CASCADE`);
  });

  it('lunas: jurnal kas = DPP + utang PPN (seimbang), pesanan PAID, langganan ACTIVE menunggu sinkron iam, event finance.premium.paid', async () => {
    const u = uuidv7();
    const { order, inv } = await newOrder(u);
    expect([Number(inv.amount), Number(order.dpp), Number(order.ppn)]).toEqual([49_900, 44_955, 4_945]);
    expect((await pay(inv.id, 49_900)).duplicate).toBe(false);
    const lines = await all(`SELECT account, side, amount::int FROM ledger_entries ORDER BY side, account`);
    expect(lines).toEqual([
      { account: 'liability:tax:ppn_out', side: 'CREDIT', amount: 4_945 },
      { account: 'revenue:subscription:premium', side: 'CREDIT', amount: 44_955 },
      { account: 'asset:escrow_bank:mitra-sandbox', side: 'DEBIT', amount: 49_900 },
    ]);
    expect(await balanced()).toBe(true);
    expect((await one(`SELECT status FROM premium_orders WHERE id=$1`, [order.id])).status).toBe('PAID');
    const sub = await one(`SELECT * FROM premium_subscriptions WHERE user_id=$1`, [u]);
    expect([sub.status, sub.plan, sub.cycle, sub.auto_renew, sub.current_period_end]).toEqual(['ACTIVE', 'INDIVIDUAL', 'MONTHLY', true, null]);
    expect(await outbox('finance.premium.paid')).toEqual([{ orderId: order.id, invoiceId: inv.id, userId: u, plan: 'INDIVIDUAL', cycle: 'MONTHLY', kind: 'NEW', amount: 49_900 }]);
  });

  it('webhook ganda (event sama) & webhook paralel (event berbeda) → satu jurnal, satu event paid', async () => {
    const u = uuidv7();
    const { inv } = await newOrder(u, { plan: 'DUO', cycle: 'YEARLY' });
    expect(Number(inv.amount)).toBe(646_400);
    const ev = `evt_${uuidv7()}`;
    await pay(inv.id, 646_400, ev);
    expect((await pay(inv.id, 646_400, ev)).duplicate).toBe(true);
    const u2 = uuidv7();
    const { inv: inv2 } = await newOrder(u2);
    const r = await Promise.all([pay(inv2.id, 49_900), pay(inv2.id, 49_900), pay(inv2.id, 49_900)]);
    expect(r.filter((x) => !x.duplicate)).toHaveLength(1);
    expect(Number((await one(`SELECT count(*) FROM ledger_transactions`)).count)).toBe(2);
    expect(await outbox('finance.premium.paid')).toHaveLength(2);
    expect(await balanced()).toBe(true);
  });

  it('nominal tidak cocok ditolak; tagihan yang sudah diganti lalu dibayar → dana dikembalikan penuh, langganan tidak berubah', async () => {
    const u = uuidv7();
    const a = await newOrder(u);
    await expect(pay(a.inv.id, 49_000)).rejects.toThrow(/≠ tagihan/);
    // Checkout baru menggantikan pesanan lama (pola voidPending) → pesanan lama VOID, invoice EXPIRED.
    await pool.query(`UPDATE premium_orders SET status='VOID' WHERE id=$1`, [a.order.id]);
    await pool.query(`UPDATE invoices SET status='EXPIRED' WHERE id=$1`, [a.inv.id]);
    await pay(a.inv.id, 49_900);
    expect(await one(`SELECT * FROM premium_subscriptions WHERE user_id=$1`, [u])).toBeUndefined();
    const rf = await one(`SELECT amount::int, status FROM refunds WHERE invoice_id=$1`, [a.inv.id]);
    expect(rf).toEqual({ amount: 49_900, status: 'REQUESTED' });
    const lines = await all(`SELECT account, side, amount::int FROM ledger_entries ORDER BY side`);
    expect(lines).toEqual([
      { account: `liability:refund:${u}`, side: 'CREDIT', amount: 49_900 },
      { account: 'asset:escrow_bank:mitra-sandbox', side: 'DEBIT', amount: 49_900 },
    ]);
    expect(await outbox('finance.premium.paid')).toHaveLength(0);
    expect(await balanced()).toBe(true);
  });

  it('checkout NEW yang lewat batas bayar tetap diterapkan bila belum berlangganan; satu pesanan menunggu per pengguna (constraint)', async () => {
    const u = uuidv7();
    const a = await newOrder(u);
    await pool.query(`UPDATE premium_orders SET status='EXPIRED' WHERE id=$1`, [a.order.id]);
    await pool.query(`UPDATE invoices SET status='EXPIRED' WHERE id=$1`, [a.inv.id]);
    await pay(a.inv.id, 49_900);
    expect((await one(`SELECT status FROM premium_orders WHERE id=$1`, [a.order.id])).status).toBe('PAID');
    const u2 = uuidv7();
    const settled = await Promise.allSettled([newOrder(u2), newOrder(u2)]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect((settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason.code).toBe('23505');
  });

  it('cermin masa dari iam: SUBSCRIPTION mengisi periode; event terlambat diabaikan; ADMIN setelah pembayaran mengambil alih', async () => {
    const u = uuidv7();
    const { order, inv } = await newOrder(u);
    await pay(inv.id, 49_900);
    const paidUntil = new Date(Date.now() + 30 * DAY).toISOString();
    const older = memberEvent(u, { reason: 'TRIAL', source: 'TRIAL', memberUntil: paidUntil });
    await new Promise((r) => setTimeout(r, 5));
    const ev = memberEvent(u, { reason: 'SUBSCRIPTION', source: 'SUBSCRIPTION', memberUntil: paidUntil, paidUntil, periodStart: new Date().toISOString(), orderId: order.id });
    expect(await tx((c) => onMemberChanged(c, ev))).toBe('SYNCED');
    expect(await tx((c) => onMemberChanged(c, older))).toBe('STALE');
    const sub = await one(`SELECT current_period_end, status FROM premium_subscriptions WHERE user_id=$1`, [u]);
    expect([new Date(sub.current_period_end).toISOString(), sub.status]).toEqual([paidUntil, 'ACTIVE']);
    expect(new Date((await one(`SELECT period_end FROM premium_orders WHERE id=$1`, [order.id])).period_end).toISOString()).toBe(paidUntil);
    // Event ADMIN yang terjadi SEBELUM pembayaran (terlambat sampai) tidak membatalkan langganan.
    expect(await tx((c) => onMemberChanged(c, memberEvent(u, { reason: 'ADMIN', source: 'ADMIN', memberUntil: null }, new Date(Date.now() - 60_000))))).toBe('IGNORED');
    const renewal = await newOrder(u, { kind: 'RENEWAL' });
    expect(await tx((c) => onMemberChanged(c, memberEvent(u, { reason: 'ADMIN', memberType: 'FREE', premium: false, source: null, memberUntil: null }, new Date(Date.now() + 1000))))).toBe('OVERRIDDEN');
    const after = await one(`SELECT status, auto_renew FROM premium_subscriptions WHERE user_id=$1`, [u]);
    expect(after).toEqual({ status: 'CANCELLED', auto_renew: false });
    expect((await one(`SELECT status FROM premium_orders WHERE id=$1`, [renewal.order.id])).status).toBe('VOID');
    expect((await one(`SELECT status FROM invoices WHERE id=$1`, [renewal.inv.id])).status).toBe('EXPIRED');
  });

  it('siklus: tagihan perpanjangan (H-3) → tenggang → berakhir; tagihan tidak terbit dua kali; ledger tetap seimbang', async () => {
    const u = uuidv7();
    const { inv } = await newOrder(u);
    await pay(inv.id, 49_900);
    const end = new Date(Date.now() + 2 * DAY);
    await pool.query(`UPDATE premium_subscriptions SET current_period_end=$2 WHERE user_id=$1`, [u, end]);
    expect(await tx((c) => stepPremium(c, u))).toBe('ISSUE_RENEWAL');
    expect(await tx((c) => stepPremium(c, u))).toBe('NONE');
    const ren = await one(`SELECT o.*, i.due_at, i.amount::int AS amount FROM premium_orders o JOIN invoices i ON i.id=o.invoice_id WHERE o.user_id=$1 AND o.kind='RENEWAL'`, [u]);
    expect([ren.status, ren.amount, new Date(ren.due_at).getTime()]).toEqual(['PENDING', 49_900, end.getTime() + 7 * DAY]);
    const due = await outbox('finance.premium.renewal_due');
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ userId: u, plan: 'INDIVIDUAL', amount: 49_900, periodEnd: end.toISOString() });
    // Periode berakhir tanpa bayar → tenggang 7 hari.
    expect(await tx((c) => stepPremium(c, u, new Date(end.getTime() + 1000)))).toBe('START_GRACE');
    const g = await one(`SELECT status, grace_until FROM premium_subscriptions WHERE user_id=$1`, [u]);
    expect([g.status, new Date(g.grace_until).getTime()]).toEqual(['PAST_DUE', end.getTime() + 7 * DAY]);
    expect(await outbox('finance.premium.grace')).toEqual([{ userId: u, periodEnd: end.toISOString(), graceUntil: new Date(end.getTime() + 7 * DAY).toISOString() }]);
    // Lewat tenggang → berakhir, tagihan perpanjangan dibatalkan, event ended.
    expect(await tx((c) => stepPremium(c, u, new Date(end.getTime() + 7 * DAY + 1000)))).toBe('EXPIRE');
    expect((await one(`SELECT status FROM premium_subscriptions WHERE user_id=$1`, [u])).status).toBe('EXPIRED');
    expect((await one(`SELECT status FROM premium_orders WHERE id=$1`, [ren.id])).status).toBe('VOID');
    expect(await outbox('finance.premium.ended')).toEqual([{ userId: u, reason: 'EXPIRED', periodEnd: end.toISOString() }]);
    expect(await balanced()).toBe(true);
  });

  it('perpanjangan dibayar saat tenggang → ACTIVE lagi, menunggu sinkron iam; event paid kind RENEWAL', async () => {
    const u = uuidv7();
    const { inv } = await newOrder(u);
    await pay(inv.id, 49_900);
    const end = new Date(Date.now() - DAY);
    await pool.query(`UPDATE premium_subscriptions SET current_period_end=$2 WHERE user_id=$1`, [u, end]);
    expect(await tx((c) => stepPremium(c, u))).toBe('START_GRACE');
    expect(await tx((c) => stepPremium(c, u))).toBe('ISSUE_RENEWAL'); // PAST_DUE tanpa tagihan → terbitkan
    const ren = await one(`SELECT o.id, o.invoice_id FROM premium_orders o WHERE o.user_id=$1 AND o.kind='RENEWAL' AND o.status='PENDING'`, [u]);
    await pay(ren.invoice_id, 49_900);
    const sub = await one(`SELECT status, grace_until, current_period_end FROM premium_subscriptions WHERE user_id=$1`, [u]);
    expect(sub).toEqual({ status: 'ACTIVE', grace_until: null, current_period_end: null });
    expect((await outbox('finance.premium.paid')).map((p: any) => p.kind)).toEqual(['NEW', 'RENEWAL']);
    expect(await tx((c) => stepPremium(c, u))).toBe('NONE'); // periode NULL → dilewati sampai iam membalas
    expect(await balanced()).toBe(true);
  });

  it('paket Pelajar tanpa verifikasi berlaku → tagihan perpanjangan DITAHAN (pemberitahuan sekali); verifikasi ulang → terbit', async () => {
    const u = uuidv7();
    const { inv } = await newOrder(u, { plan: 'STUDENT' });
    expect(Number(inv.amount)).toBe(24_900);
    await pay(inv.id, 24_900);
    const end = new Date(Date.now() + DAY);
    await pool.query(`UPDATE premium_subscriptions SET current_period_end=$2 WHERE user_id=$1`, [u, end]);
    expect(await tx((c) => stepPremium(c, u, new Date(), { studentValidUntil: new Date(end.getTime() - 1000).toISOString() }))).toBe('HELD');
    expect(await tx((c) => stepPremium(c, u, new Date(), { studentValidUntil: null }))).toBe('HELD');
    expect(await outbox('finance.premium.renewal_held')).toEqual([{ userId: u, plan: 'STUDENT', periodEnd: end.toISOString(), reason: 'STUDENT_VERIFICATION' }]);
    expect(await all(`SELECT 1 FROM premium_orders WHERE user_id=$1 AND kind='RENEWAL'`, [u])).toHaveLength(0);
    expect(await tx((c) => stepPremium(c, u, new Date(), { studentValidUntil: new Date(Date.now() + 365 * DAY).toISOString() }))).toBe('ISSUE_RENEWAL');
    // Pindah ke Individu terjadwal → tagihan memakai harga Individu tanpa syarat verifikasi.
    const u2 = uuidv7();
    const o2 = await newOrder(u2, { plan: 'STUDENT' });
    await pay(o2.inv.id, 24_900);
    await pool.query(`UPDATE premium_subscriptions SET current_period_end=$2, next_plan='INDIVIDUAL' WHERE user_id=$1`, [u2, end]);
    expect(await tx((c) => stepPremium(c, u2, new Date(), {}))).toBe('ISSUE_RENEWAL');
    expect(Number((await one(`SELECT total FROM premium_orders WHERE user_id=$1 AND kind='RENEWAL'`, [u2])).total)).toBe(49_900);
  });

  it('pendapatan periode: kas (ledger) vs diakui prorata masa yang dibeli', async () => {
    const u = uuidv7();
    const { order, inv } = await newOrder(u, { cycle: 'YEARLY' });
    await pay(inv.id, 497_000);
    // Bulan berjalan (WIB): jurnal kas jatuh di bulan ini; masa tahunan mulai awal bulan → diakui 1 bulan kalender.
    const wib = new Date(Date.now() + 7 * 3600_000);
    const y = wib.getUTCFullYear();
    const m = wib.getUTCMonth();
    const start = new Date(Date.UTC(y, m, 1) - 7 * 3600_000);
    const next = new Date(Date.UTC(y, m + 1, 1) - 7 * 3600_000);
    const endY = new Date(Date.UTC(y + 1, m, 1) - 7 * 3600_000);
    await pool.query(`UPDATE premium_orders SET period_start=$2, period_end=$3 WHERE id=$1`, [order.id, start, endY]);
    const r = await premiumRevenueForPeriod(db, `${y}-${String(m + 1).padStart(2, '0')}`);
    expect(r.cash_dpp).toBe(447_748);
    expect(r.recognized_dpp).toBe(Math.floor((447_748 * (next.getTime() - start.getTime())) / (endY.getTime() - start.getTime())));
    expect(r.recognized_dpp).toBeLessThan(r.cash_dpp);
  });
});
