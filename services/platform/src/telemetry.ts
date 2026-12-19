import { canonicalWebRoute, normalizeRoutePath } from '@rave/domain';
import { metricInc, metricObserve, reportWebError, settings, z } from '@rave/service-kit';
import type { FastifyInstance } from 'fastify';

/**
 * Ingest telemetri web (#37 tahap 2): `POST /v1/platform/telemetry` — publik (tanpa login). Balasan: 204 (diterima, atau saklar mati), 400 (skema tidak valid), 413 (> 16 KB).
 * Mati bawaan: dua saklar pengaturan platform (observability.*). Payload tak tepercaya → divalidasi ketat, dibatasi
 * ukurannya, dan error di-scrub ulang (service-kit/scrub) sebelum ke vendor. Hanya agregat anonim yang disimpan
 * (metrik Prometheus berkardinalitas terbatas); tidak ada baris DB, IP, user id, maupun User-Agent yang dicatat.
 */
const route = z.string().trim().min(1).max(120);

const vital = z.object({ t: z.literal('vital'), name: z.enum(['LCP', 'INP', 'CLS', 'TTFB']), value: z.number().finite().min(0).max(600_000), route });
const playback = z.object({
  t: z.literal('playback'),
  outcome: z.enum(['ok', 'fail']),
  ms: z.number().finite().min(0).max(600_000).optional(),
  reason: z.enum(['network', 'timeout', 'server', 'stream', 'other']).optional(),
});
const clientError = z.object({
  t: z.literal('error'),
  source: z.enum(['onerror', 'unhandledrejection', 'boundary']),
  type: z.string().max(60),
  message: z.string().max(500),
  stack: z.string().max(2500).optional(),
  route,
  release: z.string().max(40).optional(),
});
export const telemetryBody = z.object({ v: z.literal(1), events: z.array(z.discriminatedUnion('t', [vital, playback, clientError])).min(1).max(10) });
export type TelemetryEvent = z.infer<typeof telemetryBody>['events'][number];

/** Ambang "good / needs-improvement" resmi web.dev (p75). */
const THRESHOLDS = { LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25], TTFB: [800, 1800] } as const;
export function vitalRating(name: keyof typeof THRESHOLDS, value: number): 'good' | 'needs-improvement' | 'poor' {
  const [good, poor] = THRESHOLDS[name];
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor';
}

const MS_BUCKETS = [100, 200, 400, 800, 1200, 1800, 2500, 4000, 8000];
const HIST: Record<string, { metric: string; buckets: number[] }> = {
  LCP: { metric: 'rave_web_lcp_ms', buckets: MS_BUCKETS },
  INP: { metric: 'rave_web_inp_ms', buckets: [50, 100, 200, 300, 500, 800, 1500] },
  CLS: { metric: 'rave_web_cls', buckets: [0.01, 0.05, 0.1, 0.15, 0.25, 0.5, 1] },
  TTFB: { metric: 'rave_web_ttfb_ms', buckets: MS_BUCKETS },
};
const PLAY_BUCKETS = [100, 250, 500, 1000, 2000, 4000, 8000, 15000];

/** Proses satu batch sesuai saklar. Mengembalikan jumlah event yang diproses (untuk uji). */
export function ingest(events: TelemetryEvent[], flags: { rum: boolean; errors: boolean }): number {
  let n = 0;
  for (const e of events) {
    if (e.t === 'vital' && flags.rum) {
      const r = canonicalWebRoute(normalizeRoutePath(e.route)); // allowlist pola rute router; selain itu `other` (cegah ledakan kardinalitas)
      metricInc('rave_web_vitals_total', 'Pengukuran web-vitals dari browser (sampel) menurut rating & rute berpola.', { metric: e.name, rating: vitalRating(e.name, e.value), route: r });
      const h = HIST[e.name]!;
      metricObserve(h.metric, `Distribusi ${e.name} dari browser (sampel).`, h.buckets, {}, e.value);
      n++;
    } else if (e.t === 'playback' && flags.rum) {
      metricInc('rave_web_playback_start_total', 'Percobaan mulai playback di web (sampel) menurut hasil.', { outcome: e.outcome, reason: e.outcome === 'fail' ? (e.reason ?? 'other') : 'none' });
      if (e.outcome === 'ok' && e.ms !== undefined) metricObserve('rave_web_playback_start_ms', 'Latensi mulai putar di web (klik → audio berjalan), sampel.', PLAY_BUCKETS, {}, e.ms);
      n++;
    } else if (e.t === 'error' && flags.errors) {
      metricInc('rave_web_errors_total', 'Error JavaScript tak tertangani dari browser menurut sumber.', { source: e.source });
      reportWebError({ source: e.source, type: e.type, message: e.message, stack: e.stack, route: e.route, release: e.release });
      n++;
    }
  }
  return n;
}

export async function telemetryRoutes(app: FastifyInstance) {
  app.post('/v1/platform/telemetry', { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const rum = settings.bool('observability.web_rum_enabled');
    const errors = settings.bool('observability.web_errors_enabled');
    if (!rum && !errors) return reply.status(204).send(); // mati bawaan: tidak memproses apa pun
    ingest(telemetryBody.parse(req.body).events, { rum, errors });
    return reply.status(204).send();
  });
}
