import { createHmac, randomBytes } from 'node:crypto';
import { REDACT_EMAIL_KEY, REDACT_MAX_STRING, REDACT_SENSITIVE_KEY, redactString } from '@rave/domain';

/**
 * Pembersih data sebelum keluar dari proses (pelapor error). Prinsip: lebih baik kehilangan konteks daripada
 * membocorkan rahasia/PII ke vendor luar. Murni & tanpa dependensi.
 */
const SALT = process.env.SENTRY_SCRUB_SALT || randomBytes(16).toString('hex');

const SENSITIVE_KEY = REDACT_SENSITIVE_KEY;
const EMAIL_KEY = REDACT_EMAIL_KEY;
const MAX_STR = REDACT_MAX_STRING;
const MAX_DEPTH = 6;
const MAX_KEYS = 50;

export function hashEmail(email: string): string {
  return 'email:' + createHmac('sha256', SALT).update(email.trim().toLowerCase()).digest('hex').slice(0, 10);
}

/** Bersihkan string bebas: email → hash, JWT/Bearer/kunci vendor → redaksi, dipotong. Pola dibagi dengan web (@rave/domain redact). */
export function scrubString(s: string): string {
  return redactString(s, hashEmail, MAX_STR);
}

/** Bersihkan nilai bersarang (body/konteks). Kunci sensitif → "[redacted]"; kunci email → hash. */
export function scrubValue(v: unknown, depth = 0): unknown {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return scrubString(v);
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(v)) return v.slice(0, MAX_KEYS).map((x) => scrubValue(x, depth + 1));
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, MAX_KEYS)) {
      if (EMAIL_KEY.test(k)) out[k] = typeof val === 'string' ? hashEmail(val) : '[redacted]';
      else if (SENSITIVE_KEY.test(k)) out[k] = '[redacted]';
      else out[k] = scrubValue(val, depth + 1);
    }
    return out;
  }
  return '[unsupported]';
}

/** Query string: parameter sensitif (token, code, …) disembunyikan; sisanya dibersihkan. */
export function scrubQuery(rawQuery: string | undefined | null): string {
  if (!rawQuery) return '';
  const out = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(rawQuery)) {
    if (EMAIL_KEY.test(k)) out.append(k, hashEmail(v));
    else out.append(k, SENSITIVE_KEY.test(k) ? '[redacted]' : scrubString(v));
  }
  return out.toString();
}

/** Header yang aman dilaporkan (allowlist) — Authorization/Cookie/Set-Cookie dsb. tidak pernah ikut. */
const SAFE_HEADERS = ['user-agent', 'content-type', 'content-length', 'accept', 'accept-language', 'x-request-id', 'origin'];
export function safeHeaders(h: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of SAFE_HEADERS) if (typeof h[k] === 'string') out[k] = scrubString(h[k] as string);
  return out;
}

const UUID_FULL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * URL permintaan untuk LOG (bukan pelaporan error): query disamarkan (`scrubQuery`) dan segmen path yang tampak token/hash
 * panjang (>= 20 karakter, bukan UUID) diganti `:tok` (mis. `/s/t/<token>`). UUID dan segmen biasa dibiarkan agar log tetap bisa ditelusuri.
 */
export function scrubUrl(raw: string): string {
  const i = raw.indexOf('?');
  const pathPart = i < 0 ? raw : raw.slice(0, i);
  const path = pathPart
    .split('/')
    .map((seg) => (seg.length >= 20 && /^[\w~-]+$/.test(seg) && !UUID_FULL.test(seg) ? ':tok' : seg))
    .join('/');
  if (i < 0) return path;
  const q = scrubQuery(raw.slice(i + 1));
  return q ? `${path}?${q}` : path;
}
