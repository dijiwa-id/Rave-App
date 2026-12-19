import type { FastifyInstance } from 'fastify';
import { INSIGHT_RANGES, insightQueries, rangeDays, type BookingSummary } from '@rave/domain/insights';
import { requireServiceOnly, z, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
const ACTIVE = `status NOT IN ('DRAFT','SETTLED','DECLINED','WITHDRAWN','EXPIRED','CANCELLED_BY_PROMOTOR','CANCELLED_BY_ARTIST','FORCE_MAJEURE')`;
// Sama dengan `gmv_offair` di /internal/stats: nilai fee yang disepakati pada booking yang sudah terkunci (snapshot, bukan per rentang).
const CONTRACTED = `agreed_fee IS NOT NULL AND status IN ('BOOKED','BOOKED_AND_SECURED','AT_RISK','SHOW_DAY','COMPLETED','SETTLED')`;

/** Agregat dasbor Super Admin (#120) — hanya token service; tanpa nama promotor/artis. */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'booking:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<BookingSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const [r] = await q(
        `SELECT count(*) FILTER (WHERE created_at >= now() - make_interval(days => $1) AND status <> 'DRAFT')::int AS created,
                count(*) FILTER (WHERE ${ACTIVE})::int AS active, count(*) FILTER (WHERE status = 'SETTLED')::int AS settled,
                coalesce(sum(agreed_fee) FILTER (WHERE ${CONTRACTED}), 0)::bigint AS contracted
           FROM bookings`,
        [days],
      );
      const [d] = await q(`SELECT count(*) FILTER (WHERE status='OPEN')::int AS open, count(*) FILTER (WHERE status='OPEN' AND escalated_at IS NOT NULL)::int AS escalated FROM disputes`);
      return { bookings: { created_in_range: r.created, active: r.active, settled: r.settled }, booking_contracted_value_snapshot: Number(r.contracted), queues: { disputes_open: d.open, disputes_escalated: d.escalated } };
    });
  });
}
