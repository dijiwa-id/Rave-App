import type { FastifyInstance } from 'fastify';
import { cityCoords } from '@rave/domain/geo-id';
import { INSIGHT_RANGES, INSIGHTS_K_MIN, nullIfSmall, fillDays, insightQueries, rangeDays, type TicketingAnalytics, type TicketingDemographics, type TicketingSummary } from '@rave/domain/insights';
import { requireServiceOnly, z, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
const WIB = `AT TIME ZONE 'Asia/Jakarta'`;

/** Agregat dasbor Super Admin (#120) — hanya token service; hanya hitungan & rupiah utuh, tanpa pembeli/pemegang tiket. */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'ticketing:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<TicketingSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const series = await q(
        `SELECT to_char((created_at ${WIB})::date, 'YYYY-MM-DD') AS date, count(*)::int AS value FROM tickets
          WHERE status <> 'REFUNDED' AND created_at >= now() - make_interval(days => $1) GROUP BY 1`,
        [days],
      );
      const points = fillDays(series, days);
      const [g] = await q(`SELECT coalesce(sum(total),0)::bigint AS gmv FROM orders WHERE status IN ('PAID','REFUNDED') AND paid_at >= now() - make_interval(days => $1)`, [days]);
      const [e] = await q(
        `SELECT count(*) FILTER (WHERE status='PUBLISHED' AND starts_at > now())::int AS upcoming, count(*) FILTER (WHERE status='PUBLISHED')::int AS published FROM events`,
      );
      return { tickets_sold: { in_range: points.reduce((a, p) => a + p.value, 0), series: points }, gmv_gross: { in_range: Number(g.gmv) }, events: { upcoming: e.upcoming, published: e.published } };
    });
  });

  app.get('/internal/insights/demographics', only, async (): Promise<TicketingDemographics> => {
    return insightQueries(db, async (q) => {
      // Kota acara = atribut acara (publik), bukan atribut orang → tanpa ambang k.
      const rows = await q(
        `SELECT min(btrim(e.city)) AS key, count(DISTINCT e.id)::int AS events, count(t.id)::int AS tickets
           FROM events e LEFT JOIN tickets t ON t.event_id = e.id AND t.status <> 'REFUNDED'
          WHERE e.status IN ('PUBLISHED','COMPLETED') GROUP BY lower(btrim(e.city)) ORDER BY tickets DESC, events DESC LIMIT 30`,
      );
      const pts = new Map<string, { lat: number; lng: number; weight: number; label: string }>();
      for (const r of rows) {
        const c = cityCoords(r.key);
        if (!c || r.tickets <= 0) continue;
        const id = `${c[0]},${c[1]}`;
        const p = pts.get(id) ?? { lat: c[0], lng: c[1], weight: 0, label: r.key };
        p.weight += r.tickets;
        pts.set(id, p);
      }
      return { event_cities: rows, heat_events: [...pts.values()].sort((a, b) => b.weight - a.weight) };
    });
  });

  app.get('/internal/insights/analytics', only, async (req): Promise<TicketingAnalytics> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const [o] = await q(`SELECT count(*)::int AS created, count(*) FILTER (WHERE status='PAID')::int AS paid FROM orders WHERE created_at >= now() - make_interval(days => $1)`, [days]);
      const cities = await q(
        `SELECT min(btrim(e.city)) AS key, count(*)::int AS tickets FROM tickets t JOIN events e ON e.id = t.event_id
          WHERE t.status <> 'REFUNDED' AND t.created_at >= now() - make_interval(days => $1) GROUP BY lower(btrim(e.city)) ORDER BY 2 DESC LIMIT 10`,
        [days],
      );
      const tickets_by_city = cities.map((c) => ({ key: c.key, tickets: nullIfSmall(c.tickets), ...(c.tickets > 0 && c.tickets < INSIGHTS_K_MIN ? { below_k: true as const } : {}) }));
      return { orders: { created: o.created, paid: o.paid, rate: o.created > 0 ? Math.round((o.paid * 1000) / o.created) / 10 : null }, tickets_by_city };
    });
  });
}
