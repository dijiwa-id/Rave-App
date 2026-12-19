import type { FastifyInstance, FastifyRequest } from 'fastify';
import { metricInc, metricObserve, reportError } from '@rave/service-kit';

/**
 * Observabilitas galat upstream di gateway (#37 tahap 2). Dipisah dari index.ts agar perubahan di index minimal & teruji.
 * Label berkardinalitas rendah: `upstream` (nama service), `route` (pola prefix proxy, bukan URL), `status`.
 */
const BUCKETS = [0.05, 0.25, 1, 5, 15, 30, 60, 120];

/** Pola rute proxy (`/v1/ticketing/*`) → nama upstream, dari tabel ROUTES. */
export function upstreamLookup(routes: readonly (readonly [string, string])[]) {
  const m = new Map<string, string>();
  for (const [prefix, upstream] of routes) {
    m.set(`${prefix}/*`, upstream);
    m.set(prefix, upstream);
  }
  return (route: string | undefined) => (route ? m.get(route) : undefined);
}

/** Setiap respons 5xx yang melintasi proxy dihitung per upstream (termasuk yang dijawab upstream sendiri). */
export function installUpstreamMetrics(app: FastifyInstance, upstreamOf: (route: string | undefined) => string | undefined) {
  app.addHook('onResponse', (req, reply, done) => {
    if (reply.statusCode >= 500) {
      const route = req.routeOptions?.url;
      const upstream = upstreamOf(route);
      if (upstream) {
        const labels = { upstream, route: route!, status: reply.statusCode };
        metricInc('rave_gateway_upstream_5xx_total', 'Respons 5xx pada rute proxy gateway menurut upstream.', labels);
        metricObserve('rave_gateway_upstream_5xx_duration_seconds', 'Durasi permintaan proxy yang berakhir 5xx.', BUCKETS, { upstream, status: reply.statusCode }, reply.elapsedTime / 1000);
      }
    }
    done();
  });
}

/** Kegagalan menghubungi upstream (503 tak tersedia / 504 timeout) → pelapor error dengan konteks tanpa PII. */
export function reportUpstreamFailure(reply: { request: unknown; elapsedTime: number }, error: Error, upstream: string, status: number, code: string) {
  const req = reply.request as FastifyRequest;
  reportError(error, {
    req,
    requestId: req.id,
    status,
    extra: { kind: 'upstream_unavailable', upstream, errno: code, route: req.routeOptions?.url, status, duration_ms: Math.round(reply.elapsedTime) },
  });
}
