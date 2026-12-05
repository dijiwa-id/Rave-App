// Integrasi Saweria (saweran live): logika murni — verifikasi tanda tangan webhook, sensor teks donasi, durasi alert.
// Dana saweran mengalir langsung di Saweria; RAVE hanya menampilkan notifikasi (tidak menyentuh ledger/finance).
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Medan webhook Saweria yang ikut ditandatangani. */
export interface SaweriaSignedFields {
  version: string;
  id: string;
  amount_raw: number | string;
  donator_name: string;
  donator_email: string;
}

/**
 * Tanda tangan webhook Saweria: HMAC-SHA256 (hex) dengan Stream Key atas gabungan
 * `version + id + amount_raw + donator_name + donator_email`, dikirim pada header `Saweria-Callback-Signature`.
 *
 * ⚠ ASUMSI belum diverifikasi dari dokumentasi resmi Saweria (bersumber dari implementasi pihak ketiga:
 * saweria-webhook-express & arkaastudio-saweria-bridge). Uji dengan callback tes asli sebelum dipakai di produksi;
 * bila skema berbeda, ubah HANYA fungsi ini (+ tesnya) — pemanggil tidak ikut berubah.
 */
export function saweriaSignatureOf(f: SaweriaSignedFields, streamKey: string): string {
  const msg = `${f.version}${f.id}${f.amount_raw}${f.donator_name}${f.donator_email}`;
  return createHmac('sha256', streamKey).update(msg).digest('hex');
}

/** Perbandingan timing-safe; tanda tangan hilang/berbeda panjang → false (tanpa melempar). */
export function verifySaweriaSignature(f: SaweriaSignedFields, signature: string | undefined | null, streamKey: string): boolean {
  if (!signature || !streamKey) return false;
  const want = Buffer.from(saweriaSignatureOf(f, streamKey), 'utf8');
  const got = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

export const CENSORED_TEXT = '[Pesan disensor moderator]';

// Daftar dasar: promosi judi online + makian kasar. Sengaja konservatif (hindari salah sensor kata wajar);
// tim moderasi RAVE perlu melengkapi daftar ujaran SARA yang sesuai standar komunitas.
const BANNED = [
  'slotgacor', 'slotonline', 'slotmaxwin', 'togel', 'judol', 'judionline', 'judibola', 'sbobet', 'casino', 'maxwin', 'bandarbola',
  'anjing', 'bangsat', 'bajingan', 'kontol', 'memek', 'ngentot', 'jancok', 'asu',
  'kafir', 'cungkok',
].map((w) => norm(w));
const URL_RE = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|id|co|io|me|xyz|top|site|link|bet|vip|club|ly|gg)(\/\S*)?\b/i;
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's' };

/** Normalisasi satu kata: huruf kecil, leetspeak → huruf, hanya a-z, huruf berulang diringkas ("sloooot" → "slot"). */
function norm(w: string, one = 'i'): string {
  return w
    .toLowerCase()
    .replace(/[01345 7@$]/g, (c) => (c === '1' ? one : (LEET[c] ?? '')))
    .replace(/[^a-z]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/** True bila teks memuat tautan eksternal atau kata terlarang (per kata utuh; kata ≥ 6 huruf juga cocok sebagai awalan/bagian). */
export function isDonationTextBlocked(text: string): boolean {
  if (!text) return false;
  if (URL_RE.test(text)) return true;
  const raw = text.split(/[^\p{L}\p{N}@$]+/u).filter(Boolean);
  // "1" ambigu (i/l) → periksa kedua tafsiran.
  return ['i', 'l'].some((one) => {
    const words = raw.map((w) => norm(w, one)).filter(Boolean);
    const pairs = words.slice(0, -1).map((w, i) => w + words[i + 1]); // "slot gacor", "judi online"
    return BANNED.some((b) => words.some((w) => w === b || (b.length >= 6 && w.includes(b))) || pairs.includes(b));
  });
}

/**
 * Sensor teks donasi (nama pengirim & pesan). Mengembalikan teks asli bila aman, atau CENSORED_TEXT bila melanggar.
 * `enabled=false` (live.saweria_profanity_mask) → hanya tautan yang tetap disensor.
 */
export function sanitizeDonationText(text: string, enabled = true): { text: string; censored: boolean } {
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const blocked = enabled ? isDonationTextBlocked(t) : URL_RE.test(t);
  return blocked ? { text: CENSORED_TEXT, censored: true } : { text: t, censored: false };
}

/** Durasi alert (detik): dasar dari pengaturan; nominal ≥ Rp100.000 tampil 2×. */
export function tipAlertSeconds(amountIdr: number, baseSec: number): number {
  return amountIdr >= 100_000 ? baseSec * 2 : baseSec;
}

/** Ambang "nominal besar" yang memperpanjang tampilan alert. */
export const BIG_TIP_IDR = 100_000;
