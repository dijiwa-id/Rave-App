/**
 * Kelas rate limit dari path + method (tanpa query string) dengan pola ber-anchor — query seperti `?x=/ingest/`
 * tidak boleh memindahkan permintaan ke bucket longgar. Dipisah dari index.ts agar teruji.
 */
export type RateClass = 'otp' | 'hls' | 'ingest' | 'tix' | 'saweria' | 'pdf' | 'telemetry' | 'wa' | '';

export function rateClass(path: string, method = 'GET'): RateClass {
  // Penerbitan OTP dan penukaran kode/refresh token sama-sama ketat (tebakan kode OTP, penyalahgunaan biaya kirim).
  if (/^\/v1\/auth\/(otp|token)(\/|$)/.test(path)) return 'otp';
  // Mulai login sosial / peluncuran aplikasi menulis baris → bucket ketat yang sama (callback hanya mengonsumsi state).
  if (/^\/v1\/auth\/oauth\/[^/]+\/(start|app)(\/|$)/.test(path)) return 'otp';
  if (/^\/v1\/live\/hls\//.test(path)) return 'hls';
  if (/^\/v1\/live\/studio\/streams\/[^/]+\/ingest\//.test(path)) return 'ingest';
  // Kelas `tix`: pembuatan order & permintaan refund (POST); polling status order (GET) memakai bucket umum.
  // Gabung antrean ruang tunggu (POST .../events/:id/queue) memakai bucket yang sama; polling status (GET) → bucket umum.
  if (method.toUpperCase() === 'POST' && /^\/v1\/ticketing\/(orders(\/[^/]+\/refund)?|events\/[^/]+\/queue)\/?$/.test(path)) return 'tix';
  if (/^\/v1\/webhooks\/saweria\/[^/]+$/.test(path)) return 'saweria';
  // Webhook status WhatsApp (Meta): publik & tidak berkunci per-pengguna → bucket terpisah per IP agar tidak berbagi kuota API umum.
  if (/^\/v1\/webhooks\/whatsapp\/?$/.test(path)) return 'wa';
  // Unduhan invoice PDF: tiap permintaan memakai Chromium (booking) → bucket ketat terpisah.
  if (/^\/v1\/(admin\/)?(premium|pro)\/.+\/invoice\.pdf$/.test(path)) return 'pdf';
  // Telemetri web (RUM/error, #37): ingest publik tanpa login → bucket terpisah agar tidak memakan kuota API umum pengguna.
  if (method.toUpperCase() === 'POST' && path === '/v1/platform/telemetry') return 'telemetry';
  return '';
}

/** Batas per menit untuk sebuah kelas; `num` membaca registri pengaturan (real-time). */
export function rateMax(cls: RateClass, num: (key: string) => number): number {
  if (cls === 'otp') return num('security.rate_limit_otp_per_minute');
  // playlist + segmen tiap 1–4 dtk per penonton; potongan ingest tiap 1 dtk (penonton di balik satu IP/NAT)
  if (cls === 'hls' || cls === 'ingest') return 6000;
  if (cls === 'tix') return num('security.rate_limit_ticket_orders_per_minute');
  if (cls === 'saweria') return 120; // per webhook_token (lihat keyGenerator)
  if (cls === 'telemetry') return 60; // per IP; klien membatasi diri ≤ 10 batch/mnt
  if (cls === 'wa') return 600; // per IP; Meta mengirim batch status, bukan satu per pesan
  if (cls === 'pdf') return 20; // per pengguna; render Chromium ±0,5–3 dtk
  return num('security.rate_limit_per_minute');
}
