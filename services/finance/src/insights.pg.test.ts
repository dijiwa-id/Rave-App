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
  beforeEach(() => t.q(`TRUNCATE premium_orders, pro_orders, invoices CASCADE`));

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
});
