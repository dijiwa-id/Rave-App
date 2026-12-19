import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Pembantu WhatsApp Cloud API (Meta) tanpa efek samping — dipakai pengirim (messaging.ts), webhook status (notification),
 * dan uji koneksi dasbor (platform). Tidak mengimpor messaging.ts agar tidak melingkar.
 */

/** Basis Graph API; dapat dialihkan lewat env hanya untuk uji lokal (server tiruan), bukan konfigurasi dasbor. */
export const graphBase = () => (process.env.WA_GRAPH_BASE_URL?.trim() || 'https://graph.facebook.com').replace(/\/+$/, '');
export const graphVersion = () => process.env.WA_GRAPH_VERSION?.trim() || 'v21.0';
export const graphUrl = (path: string) => `${graphBase()}/${graphVersion()}/${path.replace(/^\/+/, '')}`;

// ---------- Nomor telepon ----------

/**
 * Normalisasi nomor ke E.164, konsisten dengan `normalizeDestination` di iam (kolom `users.phone`):
 * semua non-digit dibuang, awalan `0` = Indonesia (08xx → +628xx). Mengembalikan `null` bila panjang digit di luar
 * 8–15 (batas E.164) — pemanggil memperlakukannya sebagai galat permanen, bukan mengirim ke nomor ngawur.
 */
export function normalizePhone(raw: string): { e164: string; digits: string } | null {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = '62' + d.slice(1);
  if (d.length < 8 || d.length > 15 || d.startsWith('0')) return null;
  return { e164: `+${d}`, digits: d };
}

/** Samarkan deretan digit mirip nomor telepon di teks bebas (galat provider, judul galat) — PDP: nomor tidak masuk log/DB/respons. */
export const redactPhones = (s: string) => s.replace(/\+?\d{8,15}/g, (m) => '*'.repeat(Math.max(m.replace('+', '').length - 4, 0)) + m.slice(-4));

/** Samarkan nomor untuk log/tampilan: hanya 4 digit terakhir. */
export const maskPhone = (s: string) => s.replace(/\D/g, '').replace(/.(?=.{4})/g, '*');

// ---------- Galat Graph API ----------

/** Kode galat Graph yang sifatnya sementara (laju, layanan sedang bermasalah). */
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131056]);

export interface GraphError {
  status: number;
  code?: number;
  subcode?: number;
  message: string;
  retryable: boolean;
}

/** Urai galat Graph API. `secret` (access token) dibuang dari pesan agar tidak masuk log/respons. */
export function parseGraphError(status: number, text: string, secret?: string): GraphError {
  let code: number | undefined;
  let subcode: number | undefined;
  let message = text.slice(0, 300);
  try {
    const e = JSON.parse(text)?.error;
    if (e && typeof e === 'object') {
      code = typeof e.code === 'number' ? e.code : undefined;
      subcode = typeof e.error_subcode === 'number' ? e.error_subcode : undefined;
      message = String(e.error_data?.details ?? e.message ?? message).slice(0, 300);
    }
  } catch {
    /* bukan JSON */
  }
  if (secret && secret.length >= 6) message = message.split(secret).join('***');
  message = redactPhones(message);
  const retryable = status === 429 || status >= 500 || (code !== undefined && TRANSIENT_CODES.has(code));
  return { status, code, subcode, message, retryable };
}

// ---------- Tanda tangan webhook masuk ----------

/**
 * Verifikasi `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256(app secret, body mentah). Perbandingan konstan-waktu;
 * header/secret kosong atau format salah → false (tanpa melempar).
 */
export function verifyMetaSignature(rawBody: string | Buffer, header: string | undefined, appSecret: string | undefined): boolean {
  if (!header || !appSecret) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const want = createHmac('sha256', appSecret).update(rawBody).digest();
  const got = Buffer.from(m[1]!, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Bandingkan dua string rahasia (mis. verify token) tanpa membocorkan panjang/isi lewat waktu. */
export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ka = createHmac('sha256', 'cmp').update(a).digest();
  const kb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ka, kb);
}

export type WaStatus = 'sent' | 'delivered' | 'read' | 'failed';
export interface WaStatusEvent {
  wamid: string;
  status: WaStatus;
  /** Detik epoch dari Meta → ISO. */
  at: string;
  /** Nomor penerima, sudah dimasking. */
  recipient: string | null;
  errorCode: number | null;
  errorTitle: string | null;
}

/**
 * Ambil event status pengiriman dari muatan webhook Meta (`entry[].changes[].value.statuses[]`). Hanya field yang
 * dibutuhkan; isi pesan/OTP tidak pernah dibaca atau disimpan. Entri tak dikenal dilewati.
 */
export function parseMetaStatuses(payload: unknown): WaStatusEvent[] {
  const out: WaStatusEvent[] = [];
  const entries = (payload as any)?.entry;
  if (!Array.isArray(entries)) return out;
  for (const en of entries) {
    for (const ch of Array.isArray(en?.changes) ? en.changes : []) {
      for (const st of Array.isArray(ch?.value?.statuses) ? ch.value.statuses : []) {
        const status = String(st?.status ?? '');
        if (!['sent', 'delivered', 'read', 'failed'].includes(status) || typeof st?.id !== 'string' || !st.id || st.id.length > 200) continue;
        const ts = Number(st.timestamp);
        // Timestamp rusak/di luar rentang tidak boleh menggagalkan seluruh batch (toISOString melempar RangeError pada Date tak valid).
        const when = new Date(Number.isFinite(ts) && ts > 0 ? ts * 1000 : NaN);
        const err = Array.isArray(st.errors) ? st.errors[0] : undefined;
        out.push({
          wamid: st.id,
          status: status as WaStatus,
          at: (Number.isNaN(when.getTime()) ? new Date() : when).toISOString(),
          recipient: typeof st.recipient_id === 'string' ? maskPhone(st.recipient_id) : null,
          errorCode: typeof err?.code === 'number' ? err.code : null,
          errorTitle: typeof err?.title === 'string' ? redactPhones(err.title.slice(0, 200)) : typeof err?.message === 'string' ? redactPhones(err.message.slice(0, 200)) : null,
        });
      }
    }
  }
  return out;
}

// ---------- Uji koneksi (dasbor) ----------

export interface WaTestResult {
  ok: boolean;
  /** Bahasa Indonesia. */
  message: string;
  message_en: string;
}

interface Tr {
  id: string;
  en: string;
}

/** Penjelasan galat Graph untuk Super Admin (ID/EN) — 401/403/404 dibedakan karena penyebabnya berbeda. */
export function explainGraphError(e: GraphError, what: 'nomor' | 'templat'): Tr {
  if (e.status === 401 || e.code === 190)
    return { id: `Access token ditolak Meta (401): tidak valid, dicabut, atau kedaluwarsa. Buat token System User permanen lalu isi ulang. (${e.message})`, en: `Meta rejected the access token (401): invalid, revoked or expired. Create a permanent System User token and re-enter it. (${e.message})` };
  if (e.status === 403 || e.code === 10 || (e.code !== undefined && e.code >= 200 && e.code <= 299))
    return {
      id: `Token tidak berizin (403): beri aset WhatsApp Business Account ini ke System User dengan izin whatsapp_business_messaging dan whatsapp_business_management. (${e.message})`,
      en: `Token lacks permission (403): assign this WhatsApp Business Account to the System User with whatsapp_business_messaging and whatsapp_business_management. (${e.message})`,
    };
  if (e.status === 404 || (e.code === 100 && (e.subcode === 33 || e.subcode === undefined)))
    return what === 'nomor'
      ? { id: `Phone Number ID tidak ditemukan atau tidak dapat diakses token ini (404). Periksa ID di WhatsApp Manager → API Setup. (${e.message})`, en: `Phone Number ID not found or not accessible with this token (404). Check the ID in WhatsApp Manager → API Setup. (${e.message})` }
      : { id: `WABA ID tidak ditemukan atau tidak dapat diakses token ini (404). (${e.message})`, en: `WABA ID not found or not accessible with this token (404). (${e.message})` };
  if (e.retryable) return { id: `Meta sedang bermasalah atau membatasi laju (HTTP ${e.status}). Coba lagi sebentar lagi. (${e.message})`, en: `Meta is unavailable or rate limiting (HTTP ${e.status}). Try again shortly. (${e.message})` };
  return { id: `Meta menolak permintaan (HTTP ${e.status}${e.code ? `, kode ${e.code}` : ''}): ${e.message}`, en: `Meta rejected the request (HTTP ${e.status}${e.code ? `, code ${e.code}` : ''}): ${e.message}` };
}

async function graphGet(path: string, token: string): Promise<{ ok: true; body: any } | { ok: false; err: GraphError }> {
  let res: Response;
  try {
    res = await fetch(graphUrl(path), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
  } catch (e: any) {
    return { ok: false, err: { status: 0, message: redactPhones(`tidak terjangkau: ${String(e?.message ?? e).split(token).join('***')}`), retryable: true } };
  }
  const text = await res.text();
  if (!res.ok) return { ok: false, err: parseGraphError(res.status, text, token) };
  try {
    return { ok: true, body: text ? JSON.parse(text) : {} };
  } catch {
    return { ok: false, err: { status: res.status, message: 'respons bukan JSON', retryable: false } };
  }
}

/**
 * Uji konfigurasi Meta tanpa mengirim pesan: (1) baca nomor pengirim (status, nama tampilan, quality rating);
 * (2) bila WABA ID diisi, pastikan templat OTP berstatus APPROVED untuk bahasa yang dipakai.
 * `ok` hanya bila keduanya lolos (atau templat tidak dapat diperiksa karena WABA kosong → peringatan, tetap ok).
 */
export async function testWhatsAppMeta(get: (k: string) => string | undefined): Promise<WaTestResult> {
  const phoneId = get('WA_PHONE_NUMBER_ID');
  const token = get('WA_ACCESS_TOKEN');
  if (!phoneId || !token) return { ok: false, message: 'Phone Number ID dan access token wajib diisi.', message_en: 'Phone Number ID and access token are required.' };
  const idl: string[] = [];
  const enl: string[] = [];
  let ok = true;

  const ph = await graphGet(`${phoneId}?fields=display_phone_number,verified_name,quality_rating,code_verification_status,name_status,status,platform_type`, token);
  if (!ph.ok) {
    const t = explainGraphError(ph.err, 'nomor');
    return { ok: false, message: `Nomor pengirim: GAGAL — ${t.id}`, message_en: `Sender number: FAILED — ${t.en}` };
  }
  const p = ph.body;
  idl.push(`Nomor pengirim: OK — ${p.display_phone_number ?? '?'} · nama tampilan "${p.verified_name ?? '?'}" · kualitas ${p.quality_rating ?? '?'} · status ${p.status ?? p.code_verification_status ?? '?'}`);
  enl.push(`Sender number: OK — ${p.display_phone_number ?? '?'} · display name "${p.verified_name ?? '?'}" · quality ${p.quality_rating ?? '?'} · status ${p.status ?? p.code_verification_status ?? '?'}`);
  if (p.quality_rating === 'RED') {
    idl.push('Peringatan: kualitas nomor MERAH — batas pengiriman bisa diturunkan Meta.');
    enl.push('Warning: number quality is RED — Meta may lower your messaging limit.');
  }
  if (p.platform_type === 'NOT_APPLICABLE' || p.status === 'DISCONNECTED' || p.status === 'FLAGGED' || p.status === 'RESTRICTED') {
    ok = false;
    idl.push(`Nomor tidak siap mengirim (status ${p.status}).`);
    enl.push(`Number is not ready to send (status ${p.status}).`);
  }

  const waba = get('WA_WABA_ID');
  const tpl = get('WA_OTP_TEMPLATE') ?? 'rave_otp';
  const langs = [get('WA_TEMPLATE_LANG') ?? 'id', ...(get('WA_TEMPLATE_LANG_EN') ? [get('WA_TEMPLATE_LANG_EN')!] : [])];
  if (!waba) {
    idl.push(`Templat "${tpl}": tidak diperiksa (WABA ID kosong).`);
    enl.push(`Template "${tpl}": not checked (WABA ID empty).`);
  } else {
    const tp = await graphGet(`${waba}/message_templates?name=${encodeURIComponent(tpl)}&fields=name,status,language,category&limit=50`, token);
    if (!tp.ok) {
      ok = false;
      const t = explainGraphError(tp.err, 'templat');
      idl.push(`Templat "${tpl}": GAGAL diperiksa — ${t.id}`);
      enl.push(`Template "${tpl}": check FAILED — ${t.en}`);
    } else {
      const rows: { language: string; status: string; category?: string }[] = Array.isArray(tp.body?.data) ? tp.body.data : [];
      for (const lang of [...new Set(langs)]) {
        const row = rows.find((r) => r.language === lang);
        if (!row) {
          ok = false;
          idl.push(`Templat "${tpl}" (${lang}): TIDAK ADA — buat templat Authentication dengan nama & bahasa ini di WhatsApp Manager.`);
          enl.push(`Template "${tpl}" (${lang}): MISSING — create an Authentication template with this name and language in WhatsApp Manager.`);
        } else if (row.status !== 'APPROVED') {
          ok = false;
          idl.push(`Templat "${tpl}" (${lang}): ${row.status} — belum bisa dipakai, tunggu persetujuan Meta.`);
          enl.push(`Template "${tpl}" (${lang}): ${row.status} — not usable yet, wait for Meta approval.`);
        } else {
          idl.push(`Templat "${tpl}" (${lang}): APPROVED${row.category ? ` · ${row.category}` : ''}`);
          enl.push(`Template "${tpl}" (${lang}): APPROVED${row.category ? ` · ${row.category}` : ''}`);
          if (row.category && row.category !== 'AUTHENTICATION') {
            idl.push('Peringatan: kategori templat OTP bukan AUTHENTICATION (biaya lebih mahal & bisa ditolak untuk kode OTP).');
            enl.push('Warning: OTP template category is not AUTHENTICATION (costlier and may be rejected for OTP codes).');
          }
        }
      }
    }
  }
  if (!get('WA_APP_SECRET') || !get('WA_VERIFY_TOKEN')) {
    idl.push('Webhook status pengiriman belum lengkap: isi App secret dan Verify token agar status terkirim/dibaca tercatat.');
    enl.push('Delivery-status webhook incomplete: set App secret and Verify token so delivered/read statuses are recorded.');
  }
  return { ok, message: idl.join('\n'), message_en: enl.join('\n') };
}
