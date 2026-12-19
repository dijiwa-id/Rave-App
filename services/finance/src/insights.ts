import type { FastifyInstance } from 'fastify';
import { INSIGHT_RANGES, fillDays, insightQueries, rangeDays, type FinanceAnalytics, type FinanceSummary } from '@rave/domain/insights';
import { requireServiceOnly, z, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
const WIB = `AT TIME ZONE 'Asia/Jakarta'`;

/**
 * Agregat dasbor Super Admin (#120) — hanya token service. Semua nilai rupiah utuh (ADR 0003).
 * Definisi pendapatan langganan IDENTIK dengan laporan Premium/Pro:
 *   Premium = Σ premium_orders.dpp (PAID, paid_at dalam rentang) · Pro = Σ (pro_orders.total − ppn) (PAID) → neto PPN.
 * `subscription_billed_gross` = Σ total (termasuk PPN) untuk informasi. Semua basis KAS pada saat dibayar/diselesaikan (bukan MRR/pendapatan diakui),
 * jendela geser N hari, belum dikurangi biaya Midtrans/diskon. Tanpa id pembayar/organisasi.
 */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'finance:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<FinanceSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const [p] = await q(`SELECT coalesce(sum(dpp),0)::bigint AS net, coalesce(sum(total),0)::bigint AS gross FROM premium_orders WHERE status='PAID' AND paid_at >= now() - make_interval(days => $1)`, [days]);
      const [r] = await q(`SELECT coalesce(sum(total - ppn),0)::bigint AS net, coalesce(sum(total),0)::bigint AS gross FROM pro_orders WHERE status='PAID' AND paid_at >= now() - make_interval(days => $1)`, [days]);
      const series = await q(
        `SELECT date, sum(value)::bigint AS value FROM (
           SELECT to_char((paid_at ${WIB})::date, 'YYYY-MM-DD') AS date, dpp AS value FROM premium_orders WHERE status='PAID' AND paid_at >= now() - make_interval(days => $1)
           UNION ALL
           SELECT to_char((paid_at ${WIB})::date, 'YYYY-MM-DD'), total - ppn FROM pro_orders WHERE status='PAID' AND paid_at >= now() - make_interval(days => $1)) x GROUP BY 1`,
        [days],
      );
      const [a] = await q(
        `SELECT (SELECT count(*) FROM premium_subscriptions WHERE status IN ('ACTIVE','PAST_DUE'))::int AS premium,
                (SELECT count(*) FROM pro_subscriptions WHERE status IN ('ACTIVE','PAST_DUE'))::int AS pro`,
      );
      const inv = await q(
        `SELECT purpose, count(*)::int AS count, coalesce(sum(amount),0)::bigint AS gross, coalesce(sum(fee_amount),0)::bigint AS fee FROM invoices
          WHERE status='PAID' AND purpose <> 'SUBSCRIPTION' AND paid_at >= now() - make_interval(days => $1) GROUP BY 1`,
        [days],
      );
      // Tiket (basis kas, ACTUAL): refund COMPLETED menurut tanggal selesai (completed_at); fee layanan = fee invoice PAID dikurangi fee yang dikembalikan.
      const [rf] = await q(
        `SELECT count(*)::int AS n, coalesce(sum(amount),0)::bigint AS amount, coalesce(sum(fee_amount),0)::bigint AS fee FROM refunds
          WHERE purpose = 'TICKET_ORDER' AND status = 'COMPLETED' AND coalesce(completed_at, created_at) >= now() - make_interval(days => $1)`,
        [days],
      );
      const invoices_paid: FinanceSummary['invoices_paid'] = Object.fromEntries(inv.map((x) => [x.purpose, { count: x.count, gross: Number(x.gross), fee: Number(x.fee) }]));
      return {
        currency: 'IDR',
        subscription_revenue_net: Number(p.net) + Number(r.net),
        premium_net: Number(p.net),
        pro_net: Number(r.net),
        subscription_billed_gross: Number(p.gross) + Number(r.gross),
        revenue_series: fillDays(series, days),
        active: { premium: a.premium, pro: a.pro },
        invoices_paid,
        ticket: {
          refunds: Number(rf.amount),
          refunds_count: rf.n,
          service_fee_gross: invoices_paid.TICKET_ORDER?.fee ?? 0,
          service_fee_refunded: Number(rf.fee),
          service_fee: (invoices_paid.TICKET_ORDER?.fee ?? 0) - Number(rf.fee),
        },
        platform_fees: Object.values(invoices_paid).reduce((s: number, x) => s + x.fee, 0),
      };
    });
  });

  app.get('/internal/insights/analytics', only, async (req): Promise<FinanceAnalytics> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const rows = await q(
        `SELECT purpose, count(*)::int AS created, count(*) FILTER (WHERE status='PAID')::int AS paid FROM invoices
          WHERE created_at >= now() - make_interval(days => $1) GROUP BY 1`,
        [days],
      );
      return { checkout: Object.fromEntries(rows.map((x) => [x.purpose, { created: x.created, paid: x.paid, rate: x.created > 0 ? Math.round((x.paid * 1000) / x.created) / 10 : null }])) };
    });
  });
}
