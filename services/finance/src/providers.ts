import { createHash, timingSafeEqual } from 'node:crypto';
import { getIntegration } from '@rave/service-kit';

// Adapter penyedia pembayaran (payment gateway). Domain finance hanya bicara dengan kontrak ini;
// menyambungkan vendor nyata = menambah satu implementasi + kredensial, tanpa menyentuh ledger, escrow, atau alur refund.
// Penyedia aktif diatur Super Admin (Platform → Integrasi → Payment gateway); bila belum diatur dipakai env
// PAYMENT_PROVIDER / MIDTRANS_* (perilaku lama, default sandbox).

export interface RefundRequest {
  /** Id refund internal — dipakai sebagai idempotency key ke penyedia (dikirim ulang tidak membuat refund ganda). */
  refundId: string;
  invoiceId: string;
  amount: number;
  reason: string;
  /** Data pembayaran asal agar dana kembali ke metode yang sama (VA, QRIS, e-wallet, kartu). */
  payment: { method: string | null; vaNumber: string | null; paidAt: string | null; providerPaymentRef: string | null };
}

export interface RefundDispatch {
  /** PENDING = diterima penyedia, hasil akhir menyusul lewat webhook; COMPLETED = langsung selesai. */
  status: 'PENDING' | 'COMPLETED';
  providerRef: string;
}

export interface CheckoutRequest {
  invoiceId: string;
  amount: number;
  description: string;
  dueAt: Date;
  finishUrl?: string;
}
export interface CheckoutSession {
  token: string;
  redirectUrl: string;
  expiresAt: Date;
}

/** Status pembayaran dari penyedia, dinormalisasi ke event PG internal. `null` = belum final (pending). */
export interface ProviderPaymentStatus {
  eventId: string;
  invoiceId: string;
  status: 'PAID' | 'FAILED';
  amount: number;
  paidAt: string;
  method: string;
}

export interface PaymentProvider {
  name: string;
  /** Lempar error untuk kegagalan sementara (jaringan/5xx) → dicoba ulang; `PermanentRefundError` → langsung FAILED. */
  requestRefund(r: RefundRequest): Promise<RefundDispatch>;
  /** Halaman pembayaran hosted (redirect). Sandbox tidak punya — web memakai simulasi (dev). */
  createCheckout?(c: CheckoutRequest): Promise<CheckoutSession>;
  /** Tarik status terkini (rekonsiliasi saat pengguna kembali dari halaman bayar / webhook terlambat). */
  fetchStatus?(invoiceId: string): Promise<ProviderPaymentStatus | null>;
}

/** Penolakan final dari penyedia (mis. metode tidak mendukung refund, transaksi terlalu lama) — tidak dicoba ulang. */
export class PermanentRefundError extends Error {}
/** Kesalahan dari penyedia saat membuat/mengecek pembayaran (pesan aman ditampilkan ke admin). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

/**
 * Sandbox: perilaku penyedia nyata disimulasikan — refund diterima (PENDING) lalu dikonfirmasi lewat webhook
 * bertanda tangan oleh job `refund-sandbox-settle`. Tidak ada uang yang berpindah.
 */
const sandbox: PaymentProvider = {
  name: 'sandbox',
  async requestRefund(r) {
    if (r.amount <= 0) throw new PermanentRefundError('Nominal refund nol');
    return { status: 'PENDING', providerRef: `sbx_rf_${r.refundId}` };
  },
};

// ---------------------------------------------------------------- Midtrans
export interface MidtransCredentials {
  serverKey: string;
  clientKey?: string;
  production: boolean;
}

const midtransBase = (m: MidtransCredentials) => ({
  snap: m.production ? 'https://app.midtrans.com/snap/v1' : 'https://app.sandbox.midtrans.com/snap/v1',
  api: m.production ? 'https://api.midtrans.com/v2' : 'https://api.sandbox.midtrans.com/v2',
});
const basic = (key: string) => 'Basic ' + Buffer.from(`${key}:`).toString('base64');

/** Pesan dari badan respons Midtrans (error / error_messages / status_message), ≤300 karakter, kunci disamarkan. */
export function midtransMessage(json: any, m?: MidtransCredentials): string {
  const redact = (t: string): string => {
    let out = t;
    for (const k of [m?.serverKey, m?.clientKey, m?.serverKey && basic(m.serverKey), m?.serverKey && Buffer.from(`${m.serverKey}:`).toString('base64')])
      if (k) out = out.split(k).join('***');
    return out.replace(/(SB-)?Mid-(server|client)-[A-Za-z0-9_-]+/g, '***');
  };
  const parts: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  };
  add(json?.error);
  if (Array.isArray(json?.error_messages)) json.error_messages.forEach(add);
  else add(json?.error_messages);
  add(json?.status_message);
  // Badan non-JSON (mis. halaman HTML dari WAF): hanya ringkasan pendek yang sudah disamarkan.
  if (typeof json?.raw === 'string' && !parts.length) parts.push(`(body non-JSON) ${json.raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()}`.slice(0, 120));
  return redact([...new Set(parts)].join('; ')).slice(0, 300);
}

/**
 * `raw: true` = 401/403 dikembalikan sebagai `httpStatus` (untuk uji koneksi) alih-alih dilempar sebagai ProviderError.
 * Header Authorization tidak pernah masuk ke pesan galat.
 */
async function midtransFetch(url: string, m: MidtransCredentials, init: { method?: string; body?: unknown; raw?: boolean } = {}): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: { authorization: basic(m.serverKey), accept: 'application/json', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e: any) {
    throw new ProviderError(`Midtrans tidak terjangkau: ${e?.message ?? e}`, true);
  }
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  if (res.status >= 500 || res.status === 429) throw new ProviderError(`Midtrans HTTP ${res.status}`, true);
  if (!init.raw && (res.status === 401 || res.status === 403)) {
    const detail = midtransMessage(json, m);
    throw new ProviderError(
      res.status === 401
        ? `Server key Midtrans ditolak (401) — periksa kunci & mode sandbox/produksi${detail ? `: ${detail}` : ''}`
        : `Midtrans menolak akses (403)${detail ? `: ${detail}` : ''} — kunci valid tetapi akun/endpoint tidak diizinkan (cek Snap Preferences di dasbor Midtrans)`,
      false,
      res.status,
    );
  }
  return { httpStatus: res.status, ...json };
}

/** Format waktu Midtrans: "yyyy-MM-dd HH:mm:ss +0700" (WIB). */
function wib(d: Date): string {
  const t = new Date(d.getTime() + 7 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} +0700`;
}

/** Signature notifikasi Midtrans: SHA512(order_id + status_code + gross_amount + server_key). */
export function midtransSignature(orderId: string, statusCode: string, grossAmount: string, serverKey: string): string {
  return createHash('sha512').update(orderId + statusCode + grossAmount + serverKey).digest('hex');
}
export function verifyMidtransSignature(n: { order_id?: string; status_code?: string; gross_amount?: string; signature_key?: string }, serverKey: string): boolean {
  if (!n.order_id || !n.status_code || !n.gross_amount || !n.signature_key) return false;
  const want = Buffer.from(midtransSignature(n.order_id, n.status_code, n.gross_amount, serverKey), 'hex');
  const got = Buffer.from(n.signature_key, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Status transaksi Midtrans → event internal. settlement / capture+accept = PAID; cancel/expire/failure = FAILED;
 * pending / deny (boleh dicoba ulang) / capture+challenge / refund = belum final atau bukan urusan pembayaran → null.
 */
export function mapMidtransStatus(n: any): ProviderPaymentStatus | null {
  const ts = String(n.transaction_status ?? '');
  const fraud = String(n.fraud_status ?? 'accept');
  const paid = ts === 'settlement' || (ts === 'capture' && fraud === 'accept');
  // `deny` (kartu/FDS menolak) BUKAN akhir pesanan: pembeli dapat mencoba metode/kartu lain di halaman Snap yang sama
  // dengan order_id yang sama. Memperlakukannya FAILED dulu langsung membatalkan order tiket / booking (DP gagal →
  // booking batal) dan mengunci tagihan sehingga tidak bisa dibayar ulang. Bila pembeli tidak mencoba lagi, tagihan
  // berakhir lewat `expire` atau job kedaluwarsa.
  const failed = ['cancel', 'expire', 'failure'].includes(ts);
  if (!paid && !failed) return null;
  return {
    eventId: `mt_${n.transaction_id ?? n.order_id}_${paid ? 'paid' : ts}`,
    invoiceId: String(n.order_id),
    status: paid ? 'PAID' : 'FAILED',
    amount: Math.round(Number(n.gross_amount ?? 0)),
    paidAt: new Date(n.settlement_time ? `${String(n.settlement_time).replace(' ', 'T')}+07:00` : Date.now()).toISOString(),
    method: String(n.payment_type ?? 'midtrans'),
  };
}

/** Metode Midtrans yang mendukung refund lewat API; lainnya (VA, gerai) → transfer manual oleh Finance. */
const MIDTRANS_REFUND_DIRECT = new Set(['gopay', 'shopeepay', 'qris']);
const MIDTRANS_REFUND_STANDARD = new Set(['credit_card', 'akulaku', 'kredivo']);

export function midtransProvider(m: MidtransCredentials): PaymentProvider {
  const base = midtransBase(m);
  return {
    name: 'midtrans',
    async createCheckout(c) {
      const minutes = Math.max(5, Math.min(60 * 24 * 7, Math.floor((c.dueAt.getTime() - Date.now()) / 60_000)));
      const r = await midtransFetch(`${base.snap}/transactions`, m, {
        method: 'POST',
        body: {
          transaction_details: { order_id: c.invoiceId, gross_amount: c.amount },
          item_details: [{ id: c.invoiceId.slice(0, 8), price: c.amount, quantity: 1, name: c.description.slice(0, 50) }],
          expiry: { start_time: wib(new Date()), unit: 'minute', duration: minutes },
          ...(c.finishUrl ? { callbacks: { finish: c.finishUrl } } : {}),
        },
      });
      if (!r.token || !r.redirect_url) throw new ProviderError(`Midtrans menolak transaksi (HTTP ${r.httpStatus}): ${midtransMessage(r, m) || '(tanpa pesan)'}`, false, r.httpStatus);
      return { token: r.token, redirectUrl: r.redirect_url, expiresAt: new Date(Date.now() + minutes * 60_000) };
    },
    async fetchStatus(invoiceId) {
      const r = await midtransFetch(`${base.api}/${encodeURIComponent(invoiceId)}/status`, m);
      if (String(r.status_code) === '404') return null; // belum ada transaksi (pengguna belum memilih metode)
      return mapMidtransStatus(r);
    },
    async requestRefund(r) {
      if (r.amount <= 0) throw new PermanentRefundError('Nominal refund nol');
      const method = (r.payment.method ?? '').toLowerCase();
      const direct = MIDTRANS_REFUND_DIRECT.has(method);
      if (!direct && !MIDTRANS_REFUND_STANDARD.has(method))
        throw new PermanentRefundError(`Metode ${method || 'tidak diketahui'} tidak mendukung refund otomatis Midtrans — selesaikan dengan transfer manual`);
      const url = `${base.api}/${encodeURIComponent(r.invoiceId)}/refund${direct ? '/online/direct' : ''}`;
      let res: any;
      try {
        res = await midtransFetch(url, m, { method: 'POST', body: { refund_key: r.refundId, amount: r.amount, reason: r.reason.slice(0, 200) } });
      } catch (e) {
        if (e instanceof ProviderError && !e.retryable) throw new PermanentRefundError(e.message);
        throw e;
      }
      const code = String(res.status_code ?? res.httpStatus);
      if (code === '200') return { status: 'COMPLETED', providerRef: String(res.refund_key ?? res.refund_chargeback_id ?? r.refundId) };
      if (code === '201') return { status: 'PENDING', providerRef: String(res.refund_key ?? r.refundId) };
      if (code.startsWith('5')) throw new Error(`Midtrans refund ${code}: ${res.status_message ?? ''}`);
      throw new PermanentRefundError(`Midtrans menolak refund (${code}): ${res.status_message ?? ''}`);
    },
  };
}

/** Peringatan lunak bila client key tidak berawalan lazim sesuai mode (akun baru bisa berbeda; tidak memengaruhi ok). */
export function midtransClientKeyWarning(m: MidtransCredentials): string | null {
  const want = m.production ? 'Mid-client-' : 'SB-Mid-client-';
  if (m.clientKey?.startsWith(want)) return null;
  if (!m.clientKey) return `Catatan: Client key belum diisi (lazimnya berawalan "${want}") — halaman bayar Snap membutuhkannya.`;
  return `Catatan: format Client key tidak lazim untuk mode ${m.production ? 'produksi' : 'sandbox'} (lazimnya berawalan "${want}") — pastikan berasal dari akun ${m.production ? 'produksi' : 'sandbox'} yang sama dengan server key.`;
}

type Probe = { ok: boolean; line: string };

/** Core API: cek status order acak → 404 = kunci valid, 401/403 = ditolak. Tanpa membuat transaksi. */
async function probeCore(m: MidtransCredentials): Promise<Probe> {
  const r = await midtransFetch(`${midtransBase(m).api}/rave-conn-test-${Date.now()}/status`, m, { raw: true });
  const code = String(r.status_code ?? r.httpStatus);
  if (code === '404') return { ok: true, line: 'Core API: OK (kunci diterima)' };
  const detail = midtransMessage(r, m);
  if (code === '401') return { ok: false, line: 'Core API: 401 — server key ditolak; periksa kunci dan mode sandbox/produksi (kunci sandbox tidak berlaku di produksi dan sebaliknya).' };
  if (code === '403') return { ok: false, line: `Core API: 403${detail ? ` (${detail})` : ''} — akses akun ditolak; hubungi Midtrans/cek hak akses akun.` };
  return { ok: false, line: `Core API: respons tak terduga ${code}${detail ? ` (${detail})` : ''}` };
}

/**
 * Snap: POST body kosong ke /transactions TIDAK membuat transaksi — kunci valid & Snap aktif → 400 (validasi),
 * 401 = kunci salah, 403 = akses Snap ditolak untuk akun ini.
 */
async function probeSnap(m: MidtransCredentials): Promise<Probe> {
  const r = await midtransFetch(`${midtransBase(m).snap}/transactions`, m, { method: 'POST', body: {}, raw: true });
  const code = Number(r.httpStatus);
  const detail = midtransMessage(r, m);
  if (code === 400 || code === 422) return { ok: true, line: 'Snap: OK (kunci diterima; body kosong ditolak validasi seperti yang diharapkan)' };
  if (code === 401) return { ok: false, line: 'Snap: 401 — server key ditolak oleh Snap; periksa kunci dan mode sandbox/produksi.' };
  if (code === 403)
    return { ok: false, line: `Snap: 403${detail ? ` "${detail}"` : ''} — Snap ditolak untuk akun ini; cek Snap Preferences/akses akun di dasbor Midtrans (kunci Core API bisa saja valid).` };
  return { ok: false, line: `Snap: respons tak terduga HTTP ${code}${detail ? ` (${detail})` : ''}` };
}

/** Uji kredensial tanpa membuat transaksi: probe Core API dan Snap terpisah; ok=true hanya bila keduanya lolos. */
export async function testMidtrans(m: MidtransCredentials): Promise<{ ok: boolean; message: string }> {
  const run = async (name: string, f: () => Promise<Probe>): Promise<Probe> => {
    try {
      return await f();
    } catch (e: any) {
      return { ok: false, line: `${name}: gagal — ${e?.message ?? e}` };
    }
  };
  const [core, snap] = [await run('Core API', () => probeCore(m)), await run('Snap', () => probeSnap(m))];
  const ok = core.ok && snap.ok;
  const head = ok ? `Kredensial Midtrans ${m.production ? 'PRODUKSI' : 'sandbox'} valid` : `Uji koneksi Midtrans ${m.production ? 'PRODUKSI' : 'sandbox'} GAGAL`;
  const warn = midtransClientKeyWarning(m);
  return { ok, message: [head, core.line, snap.line, ...(warn ? [warn] : [])].join('\n') };
}

// ---------------------------------------------------------------- Resolusi penyedia
export interface PaymentSettings {
  source: 'dashboard' | 'env';
  provider: 'sandbox' | 'midtrans';
  midtrans: MidtransCredentials | null;
}

export async function paymentSettings(): Promise<PaymentSettings> {
  const i = await getIntegration('payment');
  const get = i ? (k: string) => i.secrets[k] || i.config[k] || undefined : (k: string) => process.env[k]?.trim() || undefined;
  const provider = ((i ? i.provider : get('PAYMENT_PROVIDER')) ?? 'sandbox').toLowerCase();
  if (provider !== 'sandbox' && provider !== 'midtrans') throw new Error(`Penyedia pembayaran tidak dikenal: ${provider} (tersedia: sandbox, midtrans)`);
  const serverKey = get('MIDTRANS_SERVER_KEY');
  const midtrans = serverKey ? { serverKey, clientKey: get('MIDTRANS_CLIENT_KEY'), production: get('MIDTRANS_MODE') === 'production' } : null;
  return { source: i ? 'dashboard' : 'env', provider, midtrans };
}

/** Penyedia untuk nama tertentu dengan kredensial terkini (refund harus lewat penyedia tempat invoice dibayar). */
export async function providerByName(name: string): Promise<PaymentProvider> {
  if (name === 'sandbox') return sandbox;
  if (name === 'midtrans') {
    const s = await paymentSettings();
    if (!s.midtrans) throw new Error('Kredensial Midtrans belum diatur (Platform → Integrasi)');
    return midtransProvider(s.midtrans);
  }
  throw new Error(`Penyedia pembayaran tidak dikenal: ${name}`);
}

/** Penyedia aktif untuk pembayaran baru. */
export async function activePaymentProvider(): Promise<PaymentProvider> {
  const s = await paymentSettings();
  if (s.provider === 'midtrans') {
    if (!s.midtrans) throw new Error('Midtrans aktif tetapi server key belum diatur (Platform → Integrasi)');
    return midtransProvider(s.midtrans);
  }
  return sandbox;
}
