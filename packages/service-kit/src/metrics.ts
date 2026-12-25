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

// ---- Metrik kustom (counter/histogram) berkardinalitas terbatas ----
// Dipakai gateway (galat upstream), platform (telemetri web) dan alur bisnis. No-op sampai /metrics diaktifkan
// (installObservability) sehingga tidak ada alokasi di instalasi tanpa scraper.
const MAX_CUSTOM_SERIES = 300; // per nama metrik
interface CustomCounter {
  help: string;
  series: Map<string, number>;
}
interface CustomHist {
  help: string;
  buckets: number[];
  series: Map<string, Series>;
}
const customCounters = new Map<string, CustomCounter>();
const customHists = new Map<string, CustomHist>();
let collecting = false;
let customDropped = 0;

const labelKey = (labels: Record<string, string | number>) =>
  Object.entries(labels)
    .map(([k, v]) => `${k}="${esc(String(v).slice(0, 80))}"`)
    .join(',');

export function metricInc(name: string, help: string, labels: Record<string, string | number> = {}, by = 1): void {
  if (!collecting) return;
  let m = customCounters.get(name);
  if (!m) customCounters.set(name, (m = { help, series: new Map() }));
  const k = labelKey(labels);
  if (!m.series.has(k) && m.series.size >= MAX_CUSTOM_SERIES) return void customDropped++;
  m.series.set(k, (m.series.get(k) ?? 0) + by);
}

interface CustomGauge {
  help: string;
  series: Map<string, number>;
}
const customGauges = new Map<string, CustomGauge>();
/** Gauge kustom (nilai terakhir menang). `null` menghapus deret. No-op sampai /metrics diaktifkan. */
export function metricSet(name: string, help: string, labels: Record<string, string | number>, value: number | null): void {
  if (!collecting) return;
  const k = labelKey(labels);
  let m = customGauges.get(name);
  if (value === null || !Number.isFinite(value)) return void m?.series.delete(k);
  if (!m) customGauges.set(name, (m = { help, series: new Map() }));
  if (!m.series.has(k) && m.series.size >= MAX_CUSTOM_SERIES) return void customDropped++;
  m.series.set(k, value);
}

export function metricObserve(name: string, help: string, buckets: number[], labels: Record<string, string | number>, value: number): void {
  if (!collecting || !Number.isFinite(value)) return;
  let m = customHists.get(name);
  if (!m) customHists.set(name, (m = { help, buckets, series: new Map() }));
  const k = labelKey(labels);
  let s = m.series.get(k);
  if (!s) {
    if (m.series.size >= MAX_CUSTOM_SERIES) return void customDropped++;
    m.series.set(k, (s = { count: 0, sum: 0, buckets: new Array(m.buckets.length).fill(0) }));
  }
  s.count++;
  s.sum += value;
  const i = m.buckets.findIndex((b) => value <= b);
  if (i >= 0) s.buckets[i]!++;
}

/** Hanya untuk pengujian. */
export function resetCustomMetrics(): void {
  customCounters.clear();
  customHists.clear();
  customGauges.clear();
  customDropped = 0;
  collecting = false;
}

/**
 * Alur bisnis-keandalan yang diturunkan dari rute HTTP (tanpa menyentuh kode service): hasil `ok` (<400),
 * `client_error` (4xx — mis. kuota habis, bukan kegagalan platform) dan `server_error` (5xx — kegagalan nyata).
 * Alert memakai `server_error`; lihat docs/OPERATIONS.md.
 */
export const BUSINESS_FLOWS: Record<string, string> = {
  'POST /v1/ticketing/orders': 'ticket_checkout',
  'POST /v1/premium/checkout': 'premium_checkout',
  'POST /v1/pro/orgs/:orgId/checkout': 'pro_checkout',
  'POST /v1/finance/invoices/:id/checkout': 'invoice_checkout',
  'POST /v1/webhooks/pg/midtrans': 'payment_webhook',
  'POST /v1/webhooks/pg/:provider': 'payment_webhook',
  'POST /v1/playback/sessions': 'playback_start',
};
const flowOutcome = (status: number) => (status >= 500 ? 'server_error' : status >= 400 ? 'client_error' : 'ok');

export interface ObservabilityOptions {
  service: string;
  pool?: pg.Pool;
  /** Uji: paksa aktif/nonaktif tanpa env. */
  metricsEnabled?: boolean;
  metricsToken?: string;
  /** Uji: timpa NODE_ENV. */
  nodeEnv?: string;
}

/** Counter proses sederhana tanpa label (mis. `rave_objectstore_denied_total`); tampil di /metrics layanan yang menaikkannya. */
export function bumpCounter(name: string, help: string, by = 1): void {
  metricInc(name, help, {}, by);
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
  customCounters.clear();
  customHists.clear();
  customGauges.clear();
  customDropped = 0;
  collecting = true;
  app.addHook('onClose', async () => void (collecting = false));

  const series = new Map<string, Series>();
  const lag: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  app.addHook('onClose', async () => lag.disable());

  app.addHook('onResponse', (req, reply, done) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    if (route === '/metrics') return done();
    const flow = BUSINESS_FLOWS[`${req.method} ${route}`];
    if (flow) metricInc('rave_business_flow_total', 'Permintaan alur bisnis (checkout, webhook pembayaran, mulai playback) menurut hasil.', { flow, outcome: flowOutcome(reply.statusCode) });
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
  for (const [name, m] of customCounters) {
    L.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} counter`);
    for (const [k, v] of m.series) L.push(`${name}{${svc}${k ? ',' + k : ''}} ${v}`);
  }
  for (const [name, m] of customGauges) {
    if (!m.series.size) continue;
    L.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} gauge`);
    for (const [k, v] of m.series) L.push(`${name}{${svc}${k ? ',' + k : ''}} ${v}`);
  }
  for (const [name, m] of customHists) {
    L.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} histogram`);
    for (const [k, s] of m.series) {
      const lbl = `${svc}${k ? ',' + k : ''}`;
      let cum = 0;
      m.buckets.forEach((b, i) => L.push(`${name}_bucket{${lbl},le="${b}"} ${(cum += s.buckets[i]!)}`));
      L.push(`${name}_bucket{${lbl},le="+Inf"} ${s.count}`, `${name}_sum{${lbl}} ${s.sum}`, `${name}_count{${lbl}} ${s.count}`);
    }
  }
  g('rave_metrics_custom_dropped_total', 'Deret metrik kustom yang dibuang karena batas kardinalitas.', customDropped, 'counter');
  if (o.pool) {
    g('rave_db_pool_total', 'Koneksi DB di pool (aktif+idle).', o.pool.totalCount);
    g('rave_db_pool_idle', 'Koneksi DB idle.', o.pool.idleCount);
    g('rave_db_pool_waiting', 'Permintaan menunggu koneksi DB.', o.pool.waitingCount);
  }
  L.push('# HELP rave_build_info Versi build.', '# TYPE rave_build_info gauge', `rave_build_info{${svc},version="${esc(BUILD_INFO.version)}",commit="${esc(BUILD_INFO.commit)}"} 1`);
  return L.join('\n') + '\n';
}
