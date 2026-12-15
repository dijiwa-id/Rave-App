import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { runWithRequestId } from './request-context.js';
import { BUILD_INFO } from './version.js';

/**
 * Metrik Prometheus buatan sendiri (tanpa prom-client). Aktif hanya bila METRICS_ENABLED=1.
 * Kardinalitas dibatasi: label `route` = pola rute Fastify (bukan URL), 404 tak terpetakan → "unmatched".
 */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const MAX_SERIES = 2000; // pagar keras jumlah deret (rute × metode × status)

interface Series {
  count: number;
  sum: number;
  buckets: number[]; // kumulatif dihitung saat render
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80:|::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.))/i;
export const isPrivateIp = (ip: string) => PRIVATE_IP.test(ip);

function tokenOk(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ObservabilityOptions {
  service: string;
  pool?: pg.Pool;
  /** Uji: paksa aktif/nonaktif tanpa env. */
  metricsEnabled?: boolean;
  metricsToken?: string;
  /** Uji: timpa NODE_ENV. */
  nodeEnv?: string;
}

/** Pasang request_id async-context + (bila diaktifkan) pengumpul & endpoint /metrics. Dipanggil SEBELUM rute didaftarkan. */
export function installObservability(app: FastifyInstance, o: ObservabilityOptions) {
  // request_id → AsyncLocalStorage: callService meneruskannya ke service hilir.
  app.addHook('onRequest', (req, _reply, done) => runWithRequestId(req.id, done));

  const enabled = o.metricsEnabled ?? process.env.METRICS_ENABLED === '1';
  if (!enabled) return { enabled: false };
  const token = o.metricsToken ?? process.env.METRICS_TOKEN ?? '';
  // Produksi wajib bertoken: tanpa itu endpoint TIDAK dipasang (404), jangan mengandalkan filter IP saja.
  if (!token && (o.nodeEnv ?? process.env.NODE_ENV) === 'production') {
    app.log?.warn?.(`[metrics] METRICS_ENABLED=1 tanpa METRICS_TOKEN di produksi — /metrics DITOLAK (set METRICS_TOKEN)`);
    return { enabled: false };
  }
  let dropped = 0;

  const series = new Map<string, Series>();
  const lag: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  app.addHook('onClose', async () => lag.disable());

  app.addHook('onResponse', (req, reply, done) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    if (route === '/metrics') return done();
    const key = `${req.method}\u0000${route}\u0000${reply.statusCode}`;
    let s = series.get(key);
    if (!s) {
      if (series.size >= MAX_SERIES) {
        dropped++;
        return done();
      }
      s = { count: 0, sum: 0, buckets: new Array(BUCKETS.length).fill(0) };
      series.set(key, s);
    }
    const sec = reply.elapsedTime / 1000;
    s.count++;
    s.sum += sec;
    const i = BUCKETS.findIndex((b) => sec <= b);
    if (i >= 0) s.buckets[i]!++;
    done();
  });

  app.get('/metrics', { config: { rateLimit: false } }, async (req, reply) => {
    // Dua lapis: (1) token bila diset; (2) tanpa token hanya peer socket privat/loopback (bukan req.ip/XFF yang bisa dipalsukan). Gateway tidak merutekan /metrics, dan
    // nginx publik memblokirnya; ini pagar terakhir bila port service terbuka salah.
    const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const ok = token ? tokenOk(bearer ?? (req.headers['x-metrics-token'] as string | undefined), token) : isPrivateIp(req.socket.remoteAddress ?? '');
    if (!ok) return reply.status(404).type('application/problem+json').send({ type: 'about:blank', title: 'Not Found', status: 404 });
    return reply.header('cache-control', 'no-store').type('text/plain; version=0.0.4; charset=utf-8').send(render(o, series, lag, dropped));
  });
  return { enabled: true };
}

function render(o: ObservabilityOptions, series: Map<string, Series>, lag: IntervalHistogram, dropped: number): string {
  const svc = `service="${esc(o.service)}"`;
  const L: string[] = [];
  const g = (name: string, help: string, v: number, type = 'gauge') => L.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name}{${svc}} ${v}`);

  L.push('# HELP rave_http_requests_total Jumlah permintaan HTTP selesai.', '# TYPE rave_http_requests_total counter');
  for (const [k, s] of series) {
    const [m, r, c] = k.split('\u0000');
    L.push(`rave_http_requests_total{${svc},method="${m}",route="${esc(r!)}",status="${c}"} ${s.count}`);
  }
  L.push('# HELP rave_http_request_duration_seconds Latensi permintaan HTTP.', '# TYPE rave_http_request_duration_seconds histogram');
  for (const [k, s] of series) {
    const [m, r, c] = k.split('\u0000');
    const lbl = `${svc},method="${m}",route="${esc(r!)}",status="${c}"`;
    let cum = 0;
    BUCKETS.forEach((b, i) => L.push(`rave_http_request_duration_seconds_bucket{${lbl},le="${b}"} ${(cum += s.buckets[i]!)}`));
    L.push(`rave_http_request_duration_seconds_bucket{${lbl},le="+Inf"} ${s.count}`);
    L.push(`rave_http_request_duration_seconds_sum{${lbl}} ${s.sum}`, `rave_http_request_duration_seconds_count{${lbl}} ${s.count}`);
  }
  const mem = process.memoryUsage();
  g('rave_process_resident_memory_bytes', 'RSS proses.', mem.rss);
  g('rave_process_heap_used_bytes', 'Heap V8 terpakai.', mem.heapUsed);
  g('rave_process_heap_total_bytes', 'Heap V8 dialokasikan.', mem.heapTotal);
  g('rave_process_uptime_seconds', 'Uptime proses.', Math.round(process.uptime()));
  const ns = (v: number) => (Number.isFinite(v) ? v / 1e9 : 0);
  g('rave_eventloop_lag_mean_seconds', 'Rerata lag event loop (jendela sejak start).', ns(lag.mean));
  g('rave_eventloop_lag_p99_seconds', 'P99 lag event loop.', ns(lag.percentile(99)));
  g('rave_eventloop_lag_max_seconds', 'Lag event loop maksimum.', ns(lag.max));
  g('rave_metrics_series_dropped_total', 'Deret metrik HTTP yang dibuang karena batas kardinalitas.', dropped, 'counter');
  if (o.pool) {
    g('rave_db_pool_total', 'Koneksi DB di pool (aktif+idle).', o.pool.totalCount);
    g('rave_db_pool_idle', 'Koneksi DB idle.', o.pool.idleCount);
    g('rave_db_pool_waiting', 'Permintaan menunggu koneksi DB.', o.pool.waitingCount);
  }
  L.push('# HELP rave_build_info Versi build.', '# TYPE rave_build_info gauge', `rave_build_info{${svc},version="${esc(BUILD_INFO.version)}",commit="${esc(BUILD_INFO.commit)}"} 1`);
  return L.join('\n') + '\n';
}
