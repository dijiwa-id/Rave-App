import { normalizeRoutePath, redactString } from '@rave/domain';

/**
 * Pelapor error browser (#37 tahap 2): window.onerror, unhandledrejection, dan error boundary rute. Tanpa dependensi.
 * Data di-scrub DI BROWSER sebelum keluar (pola sama dengan server: @rave/domain redact) lalu di-scrub ulang di server.
 * Yang dikirim: nama error, pesan ter-redaksi, stack tanpa origin/query, pola rute. TIDAK: URL mentah, body, header, token,
 * email, id pengguna, localStorage.
 */
export interface ClientErrorPayload {
  t: 'error';
  source: 'onerror' | 'unhandledrejection' | 'boundary';
  type: string;
  message: string;
  stack?: string;
  route: string;
  release?: string;
}

const MAX_MESSAGE = 300;
const MAX_STACK = 2000;

/** URL di teks bebas → hanya 2 segmen path pertama (origin, query, hash, dan segmen berikutnya dibuang: bisa memuat token). */
export function stripUrls(s: string): string {
  return s.replace(/\bhttps?:\/\/[^\s/)'"]+((?:\/[^\s/?#)'"]*)*)[^\s)'"]*/gi, (_m, path: string) => {
    const segs = path.split('/').filter(Boolean).slice(0, 2);
    return segs.length ? '/' + segs.join('/') + (path.split('/').filter(Boolean).length > 2 ? '/…' : '') : '[url]';
  });
}

export function scrubMessage(s: string): string {
  return redactString(stripUrls(String(s ?? '')), () => '[email]', MAX_MESSAGE);
}

/** Stack: origin & query dibuang (path berkas aset tetap — dibutuhkan untuk source map), lalu redaksi umum. */
export function scrubStack(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  const lines = stack
    .split('\n')
    .slice(0, 30)
    .map((l) =>
      l
        .replace(/\bhttps?:\/\/[^/\s)]+/gi, '')
        .replace(/[?#][^\s):]*(?=:\d+:\d+)/g, ''),
    );
  return redactString(lines.join('\n'), () => '[email]', MAX_STACK);
}

// Kebisingan yang bukan bug aplikasi: jaringan pengguna, ekstensi browser, error lintas-origin tanpa detail, chunk usang (ditangani reload).
const IGNORE_MESSAGE = /ResizeObserver loop|Script error\.?$|Failed to fetch|Load failed|NetworkError|Network request failed|AbortError|The operation was aborted|Non-Error promise rejection|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;
const IGNORE_FILE = /^(chrome|moz|safari|webkit)-extension:|^extension:/i;

export function shouldIgnoreError(err: unknown, filename?: string): boolean {
  if (filename && IGNORE_FILE.test(filename)) return true;
  const e = err as { message?: unknown; status?: unknown; stack?: unknown } | null | undefined;
  const msg = typeof err === 'string' ? err : String(e?.message ?? '');
  if (IGNORE_MESSAGE.test(msg)) return true;
  // ApiError 4xx = respons normal server (validasi, 401, 404) — bukan crash klien.
  if (typeof e?.status === 'number' && e.status < 500) return true;
  if (typeof e?.stack === 'string' && /(chrome|moz|safari)-extension:/i.test(e.stack)) return true;
  return false;
}

export function buildClientError(source: ClientErrorPayload['source'], err: unknown, route: string, release?: string): ClientErrorPayload {
  const e = err as { name?: unknown; message?: unknown; stack?: unknown } | null | undefined;
  const isObj = typeof err === 'object' && err !== null;
  return {
    t: 'error',
    source,
    type: String(isObj ? (e?.name ?? 'Error') : 'Error').slice(0, 60),
    message: scrubMessage(typeof err === 'string' ? err : isObj ? String(e?.message ?? '') : String(err)),
    stack: isObj && typeof e?.stack === 'string' ? scrubStack(e.stack) : undefined,
    route: normalizeRoutePath(route),
    release,
  };
}

/** Pasang listener global; mengembalikan fungsi lepas. `report` menerima payload siap-kirim (sudah di-scrub). */
export function installClientErrors(report: (p: ClientErrorPayload) => void, getRoute: () => string, release?: string, win: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const onError = (ev: Event) => {
    const e = ev as ErrorEvent;
    // Error pemuatan resource (<img>, <script>) tiba tanpa `error` — ditangani handler lain; abaikan di sini.
    if (!e.error && !e.message) return;
    if (shouldIgnoreError(e.error ?? e.message, e.filename)) return;
    report(buildClientError('onerror', e.error ?? e.message, getRoute(), release));
  };
  const onRejection = (ev: Event) => {
    const reason = (ev as PromiseRejectionEvent).reason;
    if (shouldIgnoreError(reason)) return;
    report(buildClientError('unhandledrejection', reason, getRoute(), release));
  };
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  return () => {
    win.removeEventListener('error', onError);
    win.removeEventListener('unhandledrejection', onRejection);
  };
}
