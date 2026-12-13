/**
 * Kode QR tiket berputar — port WebCrypto dari packages/domain/src/ticket.ts (rotatingCode/verifyRotatingCode) untuk
 * validasi check-in offline di perangkat gate (#26 tahap 2). Kunci = kunci gerbang tiket (hex) dari paket offline,
 * dipakai sebagai string utf-8 — harus identik dengan implementasi server (diuji di ticket-code.test.ts).
 */
export const QR_STEP_SECONDS = 15;

const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(key: string): Promise<CryptoKey> {
  let k = keyCache.get(key);
  if (!k) {
    k = crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    if (keyCache.size > 5000) keyCache.clear();
    keyCache.set(key, k);
  }
  return k;
}

export async function rotatingCode(key: string, atMs: number = Date.now(), step = QR_STEP_SECONDS): Promise<string> {
  const counter = Math.floor(atMs / 1000 / step);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(key), new TextEncoder().encode(String(counter))));
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

/** Toleransi ±1 langkah (sama dengan server) untuk selisih jam perangkat. */
export async function verifyRotatingCode(key: string, code: string, atMs: number = Date.now(), window = 1): Promise<boolean> {
  for (let w = -window; w <= window; w++) if ((await rotatingCode(key, atMs + w * QR_STEP_SECONDS * 1000)) === code) return true;
  return false;
}

const PAYLOAD_RE = /^RAVE1\.([0-9a-f-]{36})\.(\d{6})$/i;
export function parseTicketPayload(p: string): { ticketId: string; code: string } | null {
  const m = PAYLOAD_RE.exec(p.trim());
  return m ? { ticketId: m[1].toLowerCase(), code: m[2] } : null;
}
