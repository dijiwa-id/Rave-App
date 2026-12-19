// Dasbor Super Admin (#120): agregat finance terhadap Postgres ASLI — definisi pendapatan HARUS sama dengan laporan Premium/Pro.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { adminSummary } from './premium.js';
import { insightRoutes } from './insights.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('insights — finance (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('insfin', new URL('../migrations/', import.meta.url), (a, c) => insightRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE premium_orders, pro_orders, invoices, refunds CASCADE`));

  const premium = (total: number, ppn: number, status: string, ago: string) =>
    t.q(
      `INSERT INTO premium_orders (id, user_id, kind, plan, cycle, status, list_price, total, dpp, ppn, ppn_pct, paid_at, created_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'NEW', 'INDIVIDUAL', 'MONTHLY', $1::text, $2::bigint, $2::bigint, $2::bigint - $3::bigint, $3::bigint, 11, CASE WHEN $1::text = 'PAID' THEN now() - $4::interval END, now() - $4::interval)`,
      [status, total, ppn, ago],
    );
  const pro = (subtotal: number, ppn: number, status: string, ago: string) =>
    t.q(
      `INSERT INTO pro_orders (id, org_id, kind, plan, cycle, status, subtotal, ppn, total, paid_at, created_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'NEW', 'PRO', 'MONTHLY', $1::text, $2::bigint, $3::bigint, $2::bigint + $3::bigint, CASE WHEN $1::text = 'PAID' THEN now() - $4::interval END, now() - $4::interval)`,
      [status, subtotal, ppn, ago],
    );

  it('pendapatan langganan = Σ dpp Premium + Σ (total − ppn) Pro; konsisten dengan laporan; PENDING/di luar rentang tidak dihitung', async () => {
    await premium(49_900, 4_945, 'PAID', '2 days'); // dpp 44.955
    await premium(49_900, 4_945, 'PAID', '40 days'); // di luar 30d
    await premium(49_900, 4_945, 'PENDING', '1 day');
    await pro(200_000, 22_000, 'PAID', '3 days'); // total 222.000 → neto 200.000
    await pro(200_000, 22_000, 'VOID', '3 days');
    const r30 = await t.get('/internal/insights/summary?range=30d');
    expect(r30.currency).toBe('IDR');
    expect(r30.premium_net).toBe(44_955);
    expect(r30.pro_net).toBe(200_000);
    expect(r30.subscription_revenue_net).toBe(244_955);
    expect(r30.subscription_billed_gross).toBe(49_900 + 222_000);
    // sama dengan angka 30 hari di laporan Premium (adminSummary.revenue_30d)
    expect((await adminSummary(t.db)).revenue_30d).toBe(r30.premium_net);
    expect(r30.revenue_series).toHaveLength(30);
    expect(r30.revenue_series.reduce((a: number, p: any) => a + p.value, 0)).toBe(244_955);
    const r90 = await t.get('/internal/insights/summary?range=90d');
    expect(r90.premium_net).toBe(44_955 * 2);
    const r7 = await t.get('/internal/insights/summary?range=7d');
    expect(r7.subscription_revenue_net).toBe(244_955);
  });

  it('invoice per tujuan & konversi checkout', async () => {
    const inv = (purpose: string, status: string, amount: number, fee: number, ago = '1 day') =>
      t.q(
        `INSERT INTO invoices (id, purpose, reference_id, amount, escrow_amount, fee_amount, status, due_at, paid_at, payer_user_id, description, created_at)
         VALUES (gen_random_uuid(), $1::text, gen_random_uuid()::text, $2::bigint, $2::bigint - $3::bigint, $3::bigint, $4::text, now() + interval '1 day', CASE WHEN $4::text = 'PAID' THEN now() - $5::interval END, gen_random_uuid(), 'x', now() - $5::interval)`,
        [purpose, amount, fee, status, ago],
      );
    await inv('TICKET_ORDER', 'PAID', 100_000, 5_000);
    await inv('TICKET_ORDER', 'PAID', 50_000, 2_500);
    await inv('TICKET_ORDER', 'EXPIRED', 50_000, 2_500);
    await inv('TICKET_ORDER', 'PENDING', 50_000, 2_500);
    await inv('BOOKING_DP', 'PAID', 1_000_000, 50_000);
    await inv('SUBSCRIPTION', 'PAID', 49_900, 0); // dikecualikan dari invoices_paid (sudah di pendapatan langganan)
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s.invoices_paid).toEqual({ TICKET_ORDER: { count: 2, gross: 150_000, fee: 7_500 }, BOOKING_DP: { count: 1, gross: 1_000_000, fee: 50_000 } });
    expect(s.platform_fees).toBe(57_500);
    const a = await t.get('/internal/insights/analytics?range=30d');
    expect(a.checkout.TICKET_ORDER).toEqual({ created: 4, paid: 2, rate: 50 });
    expect(a.checkout.BOOKING_DP).toEqual({ created: 1, paid: 1, rate: 100 });
    expect(JSON.stringify(a) + JSON.stringify(s)).not.toMatch(/payer|[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  const inv = async (purpose: string, status: string, amount: number, fee: number, ago = '1 day') =>
    (
      await t.q(
        `INSERT INTO invoices (id, purpose, reference_id, amount, escrow_amount, fee_amount, status, due_at, paid_at, payer_user_id, description, created_at)
         VALUES (gen_random_uuid(), $1::text, gen_random_uuid()::text, $2::bigint, $2::bigint - $3::bigint, $3::bigint, $4::text, now() + interval '1 day', CASE WHEN $4::text = 'PAID' THEN now() - $5::interval END, gen_random_uuid(), 'x', now() - $5::interval) RETURNING id`,
        [purpose, amount, fee, status, ago],
      )
    )[0].id as string;
  const refund = (invoiceId: string, amount: number, fee: number, status: string, ago = '1 hour', purpose = 'TICKET_ORDER') =>
    t.q(
      `INSERT INTO refunds (id, invoice_id, purpose, reference_id, payer_user_id, escrow_amount, fee_amount, amount, escrow_pct, reason, status, created_at, completed_at)
       VALUES (gen_random_uuid(), $1, $2::text, 'ref', gen_random_uuid(), $3::bigint - $4::bigint, $4::bigint, $3::bigint, 100, 'uji', $5::text, now() - $6::interval, CASE WHEN $5::text = 'COMPLETED' THEN now() - $6::interval END)`,
      [invoiceId, purpose, amount, fee, status, ago],
    );

  it('tiket: refund penuh & parsial (COMPLETED saja, per tanggal selesai) + fee layanan neto refund fee', async () => {
    const full = await inv('TICKET_ORDER', 'PAID', 105_000, 5_000);
    const partial = await inv('TICKET_ORDER', 'PAID', 52_500, 2_500);
    await inv('TICKET_ORDER', 'PAID', 105_000, 5_000); // tanpa refund
    const pending = await inv('TICKET_ORDER', 'PAID', 105_000, 5_000);
    const old = await inv('TICKET_ORDER', 'PAID', 105_000, 5_000, '70 days');
    const booking = await inv('BOOKING_DP', 'PAID', 1_000_000, 50_000);
    await refund(full, 105_000, 5_000, 'COMPLETED'); // refund penuh termasuk fee
    await refund(partial, 25_000, 0, 'COMPLETED'); // refund parsial (fee tidak dikembalikan)
    await refund(pending, 105_000, 5_000, 'PENDING'); // belum selesai → tidak dihitung
    await refund(old, 105_000, 5_000, 'COMPLETED', '60 days'); // selesai di luar rentang 30d
    await refund(booking, 500_000, 0, 'COMPLETED', '1 hour', 'BOOKING_DP'); // bukan tiket
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s.ticket).toEqual({ refunds: 130_000, refunds_count: 2, service_fee_gross: 17_500, service_fee_refunded: 5_000, service_fee: 12_500 });
    const s90 = await t.get('/internal/insights/summary?range=90d');
    expect(s90.ticket).toEqual({ refunds: 235_000, refunds_count: 3, service_fee_gross: 22_500, service_fee_refunded: 10_000, service_fee: 12_500 });
    // invoices_paid.TICKET_ORDER tetap angka invoice (dasar service_fee_gross), bukan ditambahkan ke GMV tiket
    expect(s.invoices_paid.TICKET_ORDER).toMatchObject({ count: 4, fee: 17_500 });
  });

  it('SUBSCRIPTION tidak masuk invoices_paid/fee; order komplimen Pro total 0 tidak menambah pendapatan', async () => {
    await inv('SUBSCRIPTION', 'PAID', 49_900, 49_900);
    await t.q(
      `INSERT INTO pro_orders (id, org_id, kind, plan, cycle, status, subtotal, ppn, total, paid_at) VALUES (gen_random_uuid(), gen_random_uuid(), 'COMPLIMENTARY', 'PRO', 'MONTHLY', 'PAID', 0, 0, 0, now() - interval '1 day')`,
    );
    await pro(100_000, 11_000, 'PAID', '2 days');
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s.invoices_paid).toEqual({});
    expect(s.platform_fees).toBe(0);
    expect(s.pro_net).toBe(100_000);
    expect(s.subscription_billed_gross).toBe(111_000);
    expect(s.ticket).toEqual({ refunds: 0, refunds_count: 0, service_fee_gross: 0, service_fee_refunded: 0, service_fee: 0 });
  });

  it('batas hari WIB: 00:30 WIB dan 23:30 UTC jatuh di hari WIB yang sama; 23:30 WIB di hari sebelumnya', async () => {
    const [d] = await t.q(`SELECT to_char(((now() AT TIME ZONE 'Asia/Jakarta')::date - 3), 'YYYY-MM-DD') AS day`);
    const at = (expr: string) =>
      t.q(
        `INSERT INTO premium_orders (id, user_id, kind, plan, cycle, status, list_price, total, dpp, ppn, ppn_pct, paid_at, created_at)
         VALUES (gen_random_uuid(), gen_random_uuid(), 'NEW', 'INDIVIDUAL', 'MONTHLY', 'PAID', 1000, 1000, 900, 100, 11, ${expr}, now())`,
      );
    const D = `DATE '${d.day}'`;
    await at(`(${D}::timestamp AT TIME ZONE 'Asia/Jakarta') + interval '30 minutes'`); // 00:30 WIB hari D
    await at(`(${D}::timestamp AT TIME ZONE 'UTC') - interval '30 minutes'`); // 23:30 UTC hari D-1 = 06:30 WIB hari D
    await at(`(${D}::timestamp AT TIME ZONE 'Asia/Jakarta') - interval '30 minutes'`); // 23:30 WIB hari D-1
    const s = await t.get('/internal/insights/summary?range=30d');
    const by = Object.fromEntries(s.revenue_series.filter((p: any) => p.value).map((p: any) => [p.date, p.value]));
    const prev = new Date(Date.parse(d.day) - 86_400_000).toISOString().slice(0, 10);
    expect(by).toEqual({ [d.day]: 1_800, [prev]: 900 });
  });
});
