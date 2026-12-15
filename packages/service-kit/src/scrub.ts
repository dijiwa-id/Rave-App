import { createHmac, randomBytes } from 'node:crypto';

/**
 * Pembersih data sebelum keluar dari proses (pelapor error). Prinsip: lebih baik kehilangan konteks daripada
 * membocorkan rahasia/PII ke vendor luar. Murni & tanpa dependensi.
 */
const SALT = process.env.SENTRY_SCRUB_SALT || randomBytes(16).toString('hex');

/** Kunci yang nilainya SELALU disembunyikan (cocok sebagian, tidak peka huruf besar). */
const SENSITIVE_KEY = /phone|whatsapp|(^|[_-])wa($|[_-])|nik|ktp|npwp|address|alamat|account|rekening|bank|holder|kyc|birth|dob|selfie|pass(word|wd)?|otp|token|secret|server[_-]?key|card|authorization|cookie|cvv|cvc|signature|api[_-]?key|private|credential|^(code|pin)$|_code$|_pin$/i;
const EMAIL_KEY = /e[-_]?mail/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const JWT_RE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi;
const URL_CRED_RE = /:\/\/[^\s/@:]+:[^\s/@]+@/g;
const VENDOR_KEY_RE = /\b(?:(?:SB-)?Mid-(?:server|client)-[\w-]{8,}|re_[A-Za-z0-9_]{16,}|GOCSPX-[\w-]{8,}|ya29\.[\w.-]{8,}|AKIA[0-9A-Z]{16}|(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{8,})/g;
const PHONE_RE = /(?<![\w])(?:\+62|0)8\d{8,12}\b/g;
const ID16_RE = /\b\d{16}\b/g;
const NUM_RE = /\b\d{10,}\b/g;
// UUID (id entitas) tidak boleh dirusak oleh aturan angka/telepon: segmen 12 digit terakhir bisa berupa angka murni.
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b(?![@\w-])/gi;
const MAX_STR = 1000;
const MAX_DEPTH = 6;
const MAX_KEYS = 50;

export function hashEmail(email: string): string {
  return 'email:' + createHmac('sha256', SALT).update(email.trim().toLowerCase()).digest('hex').slice(0, 10);
}

/** Bersihkan string bebas: email → hash, JWT/Bearer → redaksi, dipotong. */
export function scrubString(s: string): string {
  const cut = s.length > MAX_STR ? s.slice(0, MAX_STR) + '…' : s;
  // split dengan grup tangkap: indeks ganjil = UUID (dibiarkan utuh agar tetap bisa dipakai debugging), genap = teks yang di-scrub.
  return cut
    .split(new RegExp(`(${UUID_RE.source})`, 'gi'))
    .map((part, i) => (i % 2 ? part : scrubPlain(part)))
    .join('');
}

function scrubPlain(cut: string): string {
  return cut
    .replace(URL_CRED_RE, '://[redacted]@')
    .replace(JWT_RE, '[jwt]')
    .replace(VENDOR_KEY_RE, '[key]').replace(BEARER_RE, '$1 [redacted]').replace(EMAIL_RE, (m) => hashEmail(m))
    .replace(PHONE_RE, '[phone]')
    .replace(ID16_RE, '[id16]')
    .replace(NUM_RE, '[num]');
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
