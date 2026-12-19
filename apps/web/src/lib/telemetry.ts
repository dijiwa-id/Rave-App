import { normalizeRoutePath } from '@rave/domain/redact';
import { installClientErrors, buildClientError, type ClientErrorPayload } from '@/lib/clientErrors';
import { observeWebVitals, type VitalName } from '@/lib/webVitals';

/**
 * Telemetri web (#37 tahap 2): web-vitals + hasil mulai playback (RUM) dan error JavaScript, dikirim ke
 * `POST /v1/platform/telemetry` (same-origin → CSP `connect-src 'self'` cukup). MATI BAWAAN: tanpa saklar pengaturan platform
 * (`observability.*`) tidak ada observer, listener, maupun request. Privasi: tanpa cookie/Authorization/user id, rute dikirim
 * sebagai POLA (`/artists/:id`) bukan URL, Do-Not-Track / Global Privacy Control dihormati.
 */
export const TELEMETRY_ENDPOINT = '/v1/platform/telemetry';

export type TelemetryEvent =
  | { t: 'vital'; name: VitalName; value: number; route: string }
  | { t: 'playback'; outcome: 'ok' | 'fail'; ms?: number; reason?: 'network' | 'timeout' | 'server' | 'stream' | 'other' }
  | ClientErrorPayload;

export interface TelemetryConfig {
  rum: boolean;
  errors: boolean;
  samplePercent: number;
}

/** Keputusan sampling sekali per muatan halaman. `rand` ∈ [0,1). */
export const isSampled = (percent: number, rand: number): boolean => Number.isFinite(percent) && percent > 0 && rand * 100 < percent;

/** Pengguna menolak pelacakan (DNT / GPC) → telemetri tidak pernah menyala, apa pun saklar server. */
export function privacySignalOptOut(nav: { doNotTrack?: string | null; globalPrivacyControl?: boolean } | undefined = typeof navigator === 'undefined' ? undefined : (navigator as any)): boolean {
  return nav?.doNotTrack === '1' || nav?.doNotTrack === 'yes' || nav?.globalPrivacyControl === true;
}

/** Router matches → pola rute (`/artists/:id`), tanpa nilai parameter. */
export function routePattern(matches: { route: { path?: string } }[]): string {
  let acc = '';
  for (const m of matches) {
    const p = m.route.path;
    if (!p) continue;
    acc = p.startsWith('/') ? p : acc.replace(/\/$/, '') + '/' + p;
  }
  return normalizeRoutePath(acc || '/');
}

// ---- Pengirim: antrean kecil, batas laju sisi klien, tanpa retry ----
export interface SenderOptions {
  transport: (events: TelemetryEvent[]) => void;
  now?: () => number;
  /** Batch maksimum per menit (sisanya dibuang). */
  maxBatchesPerMin?: number;
  /** Total event maksimum per muatan halaman. */
  maxEventsPerPage?: number;
  /** Error maksimum per menit / per muatan halaman. */
  maxErrorsPerMin?: number;
  maxErrorsPerPage?: number;
  flushDelayMs?: number;
}

export function createSender(o: SenderOptions) {
  const now = o.now ?? Date.now;
  const maxBatches = o.maxBatchesPerMin ?? 10;
  const maxEvents = o.maxEventsPerPage ?? 60;
  const maxErrMin = o.maxErrorsPerMin ?? 5;
  const maxErrPage = o.maxErrorsPerPage ?? 20;
  let queue: TelemetryEvent[] = [];
  let batchTimes: number[] = [];
  let errTimes: number[] = [];
  let errTotal = 0;
  let total = 0;
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flush() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!queue.length) return;
    const t = now();
    batchTimes = batchTimes.filter((x) => t - x < 60_000);
    const events = queue.splice(0, 10);
    if (batchTimes.length >= maxBatches) return; // dibuang: lebih baik kehilangan data daripada membanjiri server
    batchTimes.push(t);
    try {
      o.transport(events);
    } catch {
      /* telemetri tidak boleh mengganggu aplikasi */
    }
    if (queue.length) flush();
  }

  function push(e: TelemetryEvent) {
    if (total >= maxEvents) return;
    if (e.t === 'error') {
      const t = now();
      errTimes = errTimes.filter((x) => t - x < 60_000);
      if (errTimes.length >= maxErrMin || errTotal >= maxErrPage) return;
      const key = `${e.source}|${e.type}|${e.message}|${e.stack?.split('\n')[0] ?? ''}`;
      if (seen.has(key)) return; // pesan identik dilaporkan sekali per muatan halaman
      seen.add(key);
      errTimes.push(t);
      errTotal++;
    }
    total++;
    queue.push(e);
    if (queue.length >= 10 || e.t === 'error') flush();
    else if (!timer) {
      // Event lain dikumpulkan ≤ 5 dtk agar vital (4 nilai sekaligus) berangkat dalam satu batch.
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, o.flushDelayMs ?? 5000);
    }
  }
  const dispose = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    queue = [];
  };
  return { push, flush, dispose };
}

/** Kirim batch: sendBeacon (selamat saat halaman ditutup) → fetch keepalive. Tanpa kredensial/Authorization. */
export function postBatch(events: TelemetryEvent[]): void {
  const body = JSON.stringify({ v: 1, events });
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      if (navigator.sendBeacon(TELEMETRY_ENDPOINT, new Blob([body], { type: 'application/json' }))) return;
    }
    void fetch(TELEMETRY_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true, credentials: 'omit' }).catch(() => {});
  } catch {
    /* abaikan */
  }
}

// ---- Orkestrasi (singleton per muatan halaman) ----
interface Runtime {
  sampled: boolean | null;
  rumStop: (() => void) | null;
  hideStop: (() => void) | null;
  errStop: (() => void) | null;
  cfg: TelemetryConfig;
  sender: ReturnType<typeof createSender>;
  getRoute: () => string;
  release?: string;
}
let rt: Runtime | null = null;
let pageSampled: boolean | null = null;

export interface TelemetryDeps {
  transport?: (events: TelemetryEvent[]) => void;
  getRoute?: () => string;
  release?: string;
  random?: () => number;
  optOut?: boolean;
}

/**
 * Terapkan konfigurasi dari /v1/platform/config. Idempoten; dipanggil ulang saat config berubah (saklar dimatikan →
 * observer & listener dilepas, antrean dibuang). Mengembalikan fungsi bersih-bersih (uji).
 */
export function applyTelemetryConfig(cfg: TelemetryConfig, deps: TelemetryDeps = {}): () => void {
  const optOut = deps.optOut ?? privacySignalOptOut();
  const rum = cfg.rum && !optOut;
  const errors = cfg.errors && !optOut;
  if (!rum && !errors) {
    stopTelemetry();
    return stopTelemetry;
  }
  if (!rt) {
    rt = {
      sampled: null,
      rumStop: null,
      hideStop: null,
      errStop: null,
      cfg,
      sender: createSender({ transport: deps.transport ?? postBatch }),
      getRoute: deps.getRoute ?? (() => (typeof location === 'undefined' ? '/' : normalizeRoutePath(location.pathname))),
      release: deps.release,
    };
  }
  const r = rt;
  r.cfg = cfg;
  if (!r.hideStop && typeof document !== 'undefined') {
    // Halaman disembunyikan/ditutup: kirim sisa antrean sekarang (sendBeacon selamat dari unload).
    const flush = () => document.visibilityState === 'hidden' && rt?.sender.flush();
    const onHide = () => rt?.sender.flush();
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', onHide);
    r.hideStop = () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', onHide);
    };
  }
  if (deps.getRoute) r.getRoute = deps.getRoute;
  if (deps.release) r.release = deps.release;

  if (rum && !r.rumStop) {
    pageSampled ??= isSampled(cfg.samplePercent, (deps.random ?? Math.random)());
    r.sampled = pageSampled;
    if (pageSampled) {
      const route = r.getRoute(); // rute muatan halaman awal (vital diukur per muatan halaman, bukan per navigasi SPA)
      r.rumStop = observeWebVitals((name, value) => {
        if (!rt?.cfg.rum) return;
        rt.sender.push({ t: 'vital', name, value: name === 'CLS' ? Math.round(value * 1000) / 1000 : Math.round(value), route });
        queueMicrotask(() => rt?.sender.flush()); // finalize dipanggil saat halaman disembunyikan: kirim satu batch sekarang
      });
    }
  } else if (!rum && r.rumStop) {
    r.rumStop();
    r.rumStop = null;
  }
  if (errors && !r.errStop) r.errStop = installClientErrors((p) => rt?.cfg.errors && rt.sender.push(p), () => rt?.getRoute() ?? '/', r.release);
  else if (!errors && r.errStop) {
    r.errStop();
    r.errStop = null;
  }
  return stopTelemetry;
}

export function stopTelemetry(): void {
  rt?.rumStop?.();
  rt?.errStop?.();
  rt?.hideStop?.();
  rt?.sender.dispose();
  rt = null;
}

/** Hasil mulai playback (RUM): hanya bila RUM aktif & muatan halaman ini terpilih sampling. Tanpa id lagu/pengguna. */
export function reportPlaybackStart(outcome: 'ok' | 'fail', ms?: number, reason?: 'network' | 'timeout' | 'server' | 'stream' | 'other'): void {
  if (!rt?.cfg.rum || !rt.sampled) return;
  rt.sender.push({ t: 'playback', outcome, ms: ms === undefined ? undefined : Math.round(ms), reason: outcome === 'fail' ? (reason ?? 'other') : undefined });
}

/** Error boundary React Router → pelapor (tetap lewat saklar, scrub, dan batas laju yang sama). */
export function reportBoundaryError(err: unknown): void {
  if (!rt?.cfg.errors) return;
  const e = err as { status?: unknown } | null;
  if (typeof e?.status === 'number' && e.status < 500) return; // 404 rute & sejenisnya bukan crash
  rt.sender.push(buildClientError('boundary', err, rt.getRoute(), rt.release));
}

/** Klasifikasi galat mulai playback → alasan generik (tanpa pesan). Respons 4xx (402/403/404) = bukan kegagalan platform → null. */
export function playbackFailReason(e: unknown): 'network' | 'timeout' | 'server' | 'other' | null {
  const x = e as { status?: unknown; name?: unknown } | null;
  if (typeof x?.status === 'number') {
    if (x.status === 504 || x.status === 408) return 'timeout';
    if (x.status >= 500) return 'server';
    return null;
  }
  if (x?.name === 'TypeError') return 'network'; // fetch gagal (offline/DNS)
  return 'other';
}

/** Hanya untuk uji. */
export function resetTelemetryForTests() {
  stopTelemetry();
  pageSampled = null;
}
