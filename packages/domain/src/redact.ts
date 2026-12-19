/**
 * Pola pembersih PII/rahasia yang dipakai BERSAMA oleh server (service-kit/scrub.ts, pelapor error) dan web
 * (telemetri klien) agar aturannya tidak bisa menyimpang. Murni, tanpa dependensi, aman di browser & Node.
 * Prinsip: lebih baik kehilangan konteks daripada membocorkan rahasia/PII ke vendor luar.
 */

/** Kunci yang nilainya SELALU disembunyikan (cocok sebagian, tidak peka huruf besar). */
export const REDACT_SENSITIVE_KEY =
  /phone|whatsapp|(^|[_-])wa($|[_-])|nik|ktp|npwp|address|alamat|account|rekening|bank|holder|kyc|birth|dob|selfie|pass(word|wd)?|otp|token|secret|server[_-]?key|card|authorization|cookie|cvv|cvc|signature|api[_-]?key|private|credential|^(code|pin)$|_code$|_pin$/i;
export const REDACT_EMAIL_KEY = /e[-_]?mail/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const JWT_RE = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi;
const URL_CRED_RE = /:\/\/[^\s/@:]+:[^\s/@]+@/g;
const VENDOR_KEY_RE =
  /\b(?:(?:SB-)?Mid-(?:server|client)-[\w-]{8,}|re_[A-Za-z0-9_]{16,}|GOCSPX-[\w-]{8,}|ya29\.[\w.-]{8,}|AKIA[0-9A-Z]{16}|(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{8,})/g;
const PHONE_RE = /(?<![\w])(?:\+62|0)8\d{8,12}\b/g;
const ID16_RE = /\b\d{16}\b/g;
const NUM_RE = /\b\d{10,}\b/g;
// UUID (id entitas) tidak boleh dirusak oleh aturan angka/telepon: segmen 12 digit terakhir bisa berupa angka murni.
const UUID_SRC = String.raw`\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b(?![@\w-])`;

export const REDACT_MAX_STRING = 1000;

/**
 * Bersihkan string bebas: kredensial URL, JWT, kunci vendor, Bearer, email (via `onEmail`), telepon, angka panjang.
 * UUID dibiarkan utuh (berguna untuk debugging, bukan PII).
 */
export function redactString(s: string, onEmail: (email: string) => string, maxLen = REDACT_MAX_STRING): string {
  const cut = s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  // split dengan grup tangkap: indeks ganjil = UUID (dibiarkan utuh), genap = teks yang di-scrub.
  return cut
    .split(new RegExp(`(${UUID_SRC})`, 'gi'))
    .map((part, i) => (i % 2 ? part : redactPlain(part, onEmail)))
    .join('');
}

function redactPlain(cut: string, onEmail: (email: string) => string): string {
  return cut
    .replace(URL_CRED_RE, '://[redacted]@')
    .replace(JWT_RE, '[jwt]')
    .replace(VENDOR_KEY_RE, '[key]')
    .replace(BEARER_RE, '$1 [redacted]')
    .replace(EMAIL_RE, (m) => onEmail(m))
    .replace(PHONE_RE, '[phone]')
    .replace(ID16_RE, '[id16]')
    .replace(NUM_RE, '[num]');
}

/**
 * Normalisasi path/URL ke pola yang aman untuk label metrik & laporan: tanpa query/hash/origin, dan segmen yang tampak
 * seperti id/token (UUID, angka, heksa/base64 panjang) diganti `:id`. Dipakai sebagai pagar terakhir; sumber utama pola
 * rute adalah definisi rute router.
 */
export function normalizeRoutePath(input: string): string {
  let p = input.trim();
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''); // buang origin
  p = p.split(/[?#]/)[0] ?? '';
  if (!p.startsWith('/')) p = '/' + p;
  const out = p
    .split('/')
    .map((seg) => {
      if (!seg || seg.startsWith(':') || seg === '*') return seg;
      if (new RegExp(`^${UUID_SRC}$`, 'i').test(seg)) return ':id';
      if (/^\d+$/.test(seg)) return ':id';
      if (seg.length >= 20 && /^[\w~-]+$/.test(seg) && /\d/.test(seg)) return ':id'; // token/hash panjang
      if (/^[0-9a-f]{16,}$/i.test(seg)) return ':id';
      return seg.slice(0, 40);
    })
    .join('/')
    .replace(/\/{2,}/g, '/');
  return out.length > 120 ? out.slice(0, 120) : out || '/';
}

/**
 * URL/path di teks bebas (pesan error) → hanya 2 segmen path pertama; origin, query, hash, dan segmen berikutnya dibuang
 * (bisa memuat token/kode). Menangani URL absolut DAN path relatif ber-query/fragmen (`/v1/x?code=123456`).
 */
export function stripUrls(s: string): string {
  const trim = (path: string) => {
    const segs = path.split('/').filter(Boolean);
    return segs.length ? '/' + segs.slice(0, 2).join('/') + (segs.length > 2 ? '/…' : '') : '[url]';
  };
  return s
    .replace(/\bhttps?:\/\/[^\s/)'"?#]+((?:\/[^\s/?#)'"]*)*)[^\s)'"]*/gi, (_m, path: string) => trim(path))
    .replace(/(?<![\w:/.])(\/[^\s?#)'"]*)[?#][^\s)'"]*/g, (_m, path: string) => trim(path));
}
