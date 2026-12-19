import { randomUUID } from 'node:crypto';
import { normalizeRoutePath, stripUrls } from '@rave/domain';
import type { FastifyRequest } from 'fastify';
import { INSTANCE_ID } from './config.js';
import { currentRequestId } from './request-context.js';
import { safeHeaders, scrubQuery, scrubString, scrubValue } from './scrub.js';
import { BUILD_INFO } from './version.js';

/**
 * Pelapor error netral vendor: klien envelope ringan (HTTP POST) yang kompatibel dengan Sentry SaaS & GlitchTip.
 * Aktif HANYA bila SENTRY_DSN diset; tanpa DSN `reportError` adalah no-op dan tidak ada koneksi/alokasi tambahan.
 * Sengaja tanpa @sentry/node (SDK menambah puluhan MB RSS per service pada VPS 2 GB).
 */
interface Dsn {
  endpoint: string;
  auth: string;
}

let dsn: Dsn | null = null;
let serviceName = 'unknown';
let environment = 'production';
let sent: number[] = []; // cap laju: jendela geser 60 dtk
const RATE_PER_MIN = Number(process.env.SENTRY_MAX_PER_MIN) || 30; // NaN/0/kosong → bawaan, agar batas tetap berlaku
const recent = new Map<string, number>(); // dedupe pesan identik 60 dtk

/** Parse DSN `https://<key>@host[:port][/path]/<projectId>`. Tidak valid → null (pelapor nonaktif, tidak melempar). */
export function parseDsn(raw: string): Dsn | null {
  try {
    const u = new URL(raw);
    const key = u.username;
    const parts = u.pathname.split('/').filter(Boolean);
    const project = parts.pop();
    if (!key || !project || !/^https?:$/.test(u.protocol)) return null;
    const base = `${u.protocol}//${u.host}${parts.length ? '/' + parts.join('/') : ''}`;
    return {
      endpoint: `${base}/api/${project}/envelope/`,
      auth: `Sentry sentry_version=7, sentry_client=rave-lite/1, sentry_key=${key}`,
    };
  } catch {
    return null;
  }
}

export function initErrorReporting(service: string, rawDsn = process.env.SENTRY_DSN): boolean {
  serviceName = service;
  environment = process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'production';
  sent = [];
  sentWeb = [];
  recent.clear();
  recentWeb.clear();
  dsn = rawDsn ? parseDsn(rawDsn) : null;
  return dsn !== null;
}
export const errorReportingEnabled = () => dsn !== null;

function frames(stack: string | undefined) {
  if (!stack) return undefined;
  const out: { function?: string; filename: string; lineno?: number; colno?: number }[] = [];
  for (const line of stack.split('\n').slice(1, 40)) {
    const m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (m) out.push({ function: m[1], filename: m[2]!.replace(/^file:\/\//, ''), lineno: Number(m[3]), colno: Number(m[4]) });
  }
  return { frames: out.reverse() }; // urutan Sentry: pemanggil → pemanggilan terakhir
}

const pending = new Set<Promise<unknown>>();
/** Tunggu pengiriman yang sedang berjalan (maks `ms`) — dipakai sebelum proses keluar. */
export async function flushErrorReports(ms = 1000): Promise<void> {
  if (!pending.size) return;
  await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, ms).unref())]);
}

/** Error driver pg (kode 5 karakter + severity): pesan/detail memuat nilai data → hanya kode, constraint, tabel. */
function pgSummary(e: unknown): string | null {
  const x = e as { code?: unknown; severity?: unknown; constraint?: unknown; table?: unknown };
  if (typeof x?.code !== 'string' || x.code.length !== 5 || !x.severity) return null;
  const safe = (v: unknown) => (typeof v === 'string' && /^[\w.$-]{1,80}$/.test(v) ? v : '-');
  return `pg:${x.code} constraint=${safe(x.constraint)} table=${safe(x.table)}`;
}

export interface ReportContext {
  req?: FastifyRequest;
  requestId?: string;
  status?: number;
  extra?: Record<string, unknown>;
}

/** Susun event ter-scrub. Diekspor untuk pengujian. */
export function buildEvent(err: unknown, ctx: ReportContext = {}) {
  const e = err instanceof Error ? err : new Error(typeof err === 'string' ? scrubString(err) : JSON.stringify(scrubValue(err)));
  const pg = pgSummary(err);
  const req = ctx.req;
  const requestId = ctx.requestId ?? (req?.id as string | undefined) ?? currentRequestId();
  const route = req?.routeOptions?.url;
  const rawUrl = req?.url ?? '';
  const q = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
  return {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    release: BUILD_INFO.version,
    environment,
    server_name: INSTANCE_ID,
    dist: BUILD_INFO.commit,
    transaction: route ? `${req!.method} ${route}` : undefined,
    exception: { values: [{ type: e.name || 'Error', value: pg ?? scrubString(e.message || ''), stacktrace: frames(e.stack) }] },
    request: req
      ? {
          method: req.method,
          // Path asli bisa memuat token (/s/t/<id>): kirim pola rute, bukan URL mentah.
          url: route ?? '[unmatched]',
          query_string: scrubQuery(q),
          headers: safeHeaders(req.headers as Record<string, unknown>),
          // Body tidak dikirim secara bawaan (bisa memuat PII); aktifkan eksplisit dengan SENTRY_SEND_BODY=1.
          data: process.env.SENTRY_SEND_BODY === '1' && req.body !== undefined ? scrubValue(req.body) : undefined,
        }
      : undefined,
    user: (req as any)?.user?.sub ? { id: String((req as any).user.sub) } : undefined, // hanya id — tanpa email/IP
    tags: { service: serviceName, request_id: requestId, status: ctx.status },
    extra: ctx.extra ? (scrubValue(ctx.extra) as Record<string, unknown>) : undefined,
  };
}

/** Kirim envelope (fire-and-forget, timeout 3 dtk). Tidak pernah melempar. */
function dispatch(event: { event_id: string }): void {
  if (!dsn) return;
  const body =
    JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() }) + '\n' + JSON.stringify({ type: 'event' }) + '\n' + JSON.stringify(event) + '\n';
  const { endpoint, auth } = dsn;
  // redirect manual: header auth tidak boleh diikutkan ke host lain.
  const p = fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': auth }, body, signal: AbortSignal.timeout(3000), redirect: 'manual' })
    .then((r) => r.body?.cancel())
    .catch(() => {})
    .finally(() => pending.delete(p));
  pending.add(p);
}

/** Kirim bila aktif. Tidak pernah melempar & tidak menunggu. */
export function reportError(err: unknown, ctx: ReportContext = {}): void {
  if (!dsn) return;
  try {
    const now = Date.now();
    sent = sent.filter((t) => now - t < 60_000);
    if (sent.length >= RATE_PER_MIN) return;
    const key = `${(err as Error)?.name}:${(err as Error)?.message}`.slice(0, 200);
    if ((recent.get(key) ?? 0) > now - 60_000) return;
    recent.set(key, now);
    if (recent.size > 200) for (const [k, t] of recent) if (t < now - 60_000) recent.delete(k);
    sent.push(now);
    dispatch(buildEvent(err, ctx));
  } catch {
    /* pelapor tidak boleh menjatuhkan service */
  }
}

// ---- Error dari browser (web) ----
// Datang lewat endpoint ingest publik (tak tepercaya): semua field di-scrub ULANG di sini dengan aturan yang sama,
// dibatasi panjangnya, dan memakai cap laju terpisah agar banjir error web tidak menutup laporan backend.
const WEB_RATE_PER_MIN = Number(process.env.SENTRY_WEB_MAX_PER_MIN) || 10;
let sentWeb: number[] = [];
const recentWeb = new Map<string, number>();

export interface WebErrorInput {
  source: 'onerror' | 'unhandledrejection' | 'boundary';
  type: string;
  message: string;
  stack?: string;
  /** Pola rute (bukan URL mentah). */
  route: string;
  release?: string;
}

/** Stack browser (Chrome `at fn (url:l:c)` / Firefox-Safari `fn@url:l:c`) → frame Sentry; hanya path berkas (tanpa origin/query). */
export function parseBrowserStack(stack: string | undefined) {
  if (!stack) return undefined;
  const out: { function?: string; filename: string; lineno?: number; colno?: number }[] = [];
  for (const raw of stack.split('\n').slice(0, 60)) {
    const line = raw.trim();
    const m = /^at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line) ?? /^(.*?)@(.+?):(\d+):(\d+)$/.exec(line);
    if (!m) continue;
    let file = m[2]!;
    try {
      file = new URL(file).pathname;
    } catch {
      file = file.split(/[?#]/)[0]!;
    }
    out.push({ function: m[1] ? scrubString(m[1]).slice(0, 80) : undefined, filename: scrubString(file).slice(0, 120), lineno: Number(m[3]), colno: Number(m[4]) });
    if (out.length >= 30) break;
  }
  return out.length ? { frames: out.reverse() } : undefined;
}

/** Susun event ter-scrub dari laporan klien. Diekspor untuk pengujian. */
export function buildWebEvent(i: WebErrorInput) {
  return {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'javascript',
    level: 'error',
    release: /^[\w.+-]{1,40}$/.test(i.release ?? '') ? i.release : BUILD_INFO.version,
    environment,
    server_name: INSTANCE_ID,
    transaction: normalizeRoutePath(i.route),
    exception: { values: [{ type: scrubString(stripUrls(i.type)).slice(0, 60) || 'Error', value: scrubString(stripUrls(i.message)).slice(0, 500), stacktrace: parseBrowserStack(i.stack) }] },
    // Datang dari browser anonim tanpa autentikasi: tandai tak terverifikasi (jangan jadikan dasar keputusan/alert kritis).
    tags: { service: 'web', source: 'web-unverified', kind: i.source, request_id: currentRequestId() },
    // Sengaja TANPA request/user/headers/IP: ini laporan dari perangkat pengguna anonim.
  };
}

/** Teruskan error web ke vendor bila DSN aktif. Mengembalikan true bila dikirim (untuk metrik/uji). */
export function reportWebError(i: WebErrorInput): boolean {
  if (!dsn) return false;
  try {
    const now = Date.now();
    sentWeb = sentWeb.filter((t) => now - t < 60_000);
    if (sentWeb.length >= WEB_RATE_PER_MIN) return false;
    const key = `${i.source}:${i.type}:${i.message}`.slice(0, 200);
    if ((recentWeb.get(key) ?? 0) > now - 60_000) return false;
    recentWeb.set(key, now);
    if (recentWeb.size > 200) for (const [k, t] of recentWeb) if (t < now - 60_000) recentWeb.delete(k);
    sentWeb.push(now);
    dispatch(buildWebEvent(i));
    return true;
  } catch {
    return false;
  }
}
