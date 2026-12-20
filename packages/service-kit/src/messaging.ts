import { createHmac } from 'node:crypto';
import { assertPublicRelay } from './egress.js';
import { getIntegration } from './integrations.js';
import { settings } from './settings.js';
import { graphUrl, normalizePhone, parseGraphError, redactPhones } from './whatsapp.js';

/**
 * Pengiriman pesan keluar (GO-LIVE P0 #1): OTP login, OTP tanda tangan kontrak, dan notifikasi email/WhatsApp.
 * Provider dipilih lewat env — tanpa dependency tambahan (HTTP API via fetch):
 *
 *   EMAIL_PROVIDER = log | resend | mailgun | postmark | webhook      (default: log)
 *     EMAIL_FROM                         alamat pengirim, mis. "RAVE <no-reply@rave.id>"
 *     RESEND_API_KEY                     (resend)
 *     MAILGUN_API_KEY, MAILGUN_DOMAIN    (mailgun; MAILGUN_BASE_URL=https://api.eu.mailgun.net untuk region EU)
 *     POSTMARK_SERVER_TOKEN              (postmark)
 *     EMAIL_WEBHOOK_URL                  (webhook: relay sendiri/SES/SMTP gateway; body JSON ditandatangani HMAC MESSAGING_WEBHOOK_SECRET)
 *
 *   WHATSAPP_PROVIDER = log | meta | webhook                          (default: log)
 *     WA_PHONE_NUMBER_ID, WA_ACCESS_TOKEN (meta — WhatsApp Cloud API)
 *     WA_OTP_TEMPLATE                    nama templat autentikasi yang disetujui Meta (wajib untuk OTP; default "rave_otp")
 *     WA_TEMPLATE_LANG                   default "id"
 *     WHATSAPP_WEBHOOK_URL               (webhook: BSP lain)
 *
 *     WA_NOTIFY_TEMPLATE                 (opsional) templat Utility 3 variabel {{1}} judul, {{2}} isi, {{3}} tautan untuk notifikasi
 *     WA_TEMPLATE_LANG_EN, WA_WABA_ID, WA_APP_SECRET, WA_VERIFY_TOKEN (bahasa Inggris, uji templat, webhook status)
 *
 * Email dan WhatsApp juga dapat diatur Super Admin di dasbor (Platform → Integrasi) — konfigurasi dasbor menang atas env;
 * kunci yang dipakai sama dengan nama env di atas.
 *
 * `log` hanya mencatat (tanpa isi kode) — di produksi berarti TIDAK ADA yang bisa login; preflight memblokirnya.
 */

export type EmailProvider = 'log' | 'resend' | 'mailgun' | 'postmark' | 'webhook';
export type WhatsAppProvider = 'log' | 'meta' | 'webhook';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Tag kategori untuk analitik provider (otp, notification, contract). */
  tag?: string;
  /** Lampiran (mis. invoice PDF). Maks. 3 berkas & 8 MB total; adapter `log` tidak mengirim apa pun. */
  attachments?: EmailAttachment[];
}
export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}
export const EMAIL_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
export interface WhatsAppMessage {
  /** E.164, mis. +6281234567890. */
  to: string;
  text: string;
  /** Untuk OTP: kirim lewat templat autentikasi (pesan bebas hanya boleh dalam jendela 24 jam). */
  otpCode?: string;
  /** Bahasa penerima (locale akun) untuk memilih templat; bawaan = bahasa templat di konfigurasi. */
  lang?: 'id' | 'en';
  /** Notifikasi: bila templat notifikasi dikonfigurasi, dikirim lewat templat (pesan bebas hanya sah di jendela 24 jam). */
  notify?: { title: string; body: string; link?: string };
}
export interface SendResult {
  provider: string;
  id?: string;
}

export class DeliveryError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const env = (k: string) => process.env[k]?.trim() || undefined;
export const emailProvider = (): EmailProvider => (env('EMAIL_PROVIDER') as EmailProvider) ?? 'log';
export const whatsappProvider = (): WhatsAppProvider => (env('WHATSAPP_PROVIDER') as WhatsAppProvider) ?? 'log';

/** Ringkasan konfigurasi (tanpa secret) untuk /readyz, preflight, dan dasbor platform. */
export function messagingStatus() {
  const missing: string[] = [];
  const need = (...keys: string[]) => keys.forEach((k) => !env(k) && missing.push(k));
  const e = emailProvider();
  if (e !== 'log') need('EMAIL_FROM');
  if (e === 'resend') need('RESEND_API_KEY');
  if (e === 'mailgun') need('MAILGUN_API_KEY', 'MAILGUN_DOMAIN');
  if (e === 'postmark') need('POSTMARK_SERVER_TOKEN');
  if (e === 'webhook') need('EMAIL_WEBHOOK_URL');
  const w = whatsappProvider();
  if (w === 'meta') need('WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN');
  if (w === 'webhook') need('WHATSAPP_WEBHOOK_URL');
  return { email: e, whatsapp: w, missing, ready: e !== 'log' && missing.length === 0 };
}

const mask = (s: string) => (s.includes('@') ? s.replace(/^(.{2}).*(@.*)$/, '$1***$2') : s.replace(/.(?=.{4})/g, '*'));
let logger: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void } = {
  info: (o, m) => console.log(JSON.stringify({ level: 30, msg: m, ...o })),
  warn: (o, m) => console.warn(JSON.stringify({ level: 40, msg: m, ...o })),
};
export function setMessagingLogger(l: typeof logger) {
  logger = l;
}

async function http(url: string, init: RequestInit & { timeoutMs?: number }): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 10_000) });
  } catch (e: any) {
    throw new DeliveryError(`provider tidak terjangkau: ${e?.message ?? e}`, true);
  }
  const text = await res.text();
  if (!res.ok) {
    // 429 & 5xx dapat dicoba ulang; 4xx lain = konfigurasi/alamat salah.
    throw new DeliveryError(`provider HTTP ${res.status}: ${text.slice(0, 300)}`, res.status === 429 || res.status >= 500);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

async function signedWebhook(url: string, payload: unknown, secretOverride?: string) {
  // Secret relay WAJIB eksplisit: jatuh ke INTERNAL_SERVICE_SECRET akan membocorkan secret antar-service ke pihak ketiga (relay mem-verifikasi dengan kunci yang sama).
  const secret = secretOverride ?? env('MESSAGING_WEBHOOK_SECRET');
  if (!secret) throw new DeliveryError('secret relay webhook belum diisi', false);
  try {
    await assertPublicRelay(url);
  } catch (e: any) {
    throw new DeliveryError(`relay webhook ditolak: ${e?.message ?? e}`, false);
  }
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return http(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rave-timestamp': ts, 'x-rave-signature': sig }, body });
}

/** Konfigurasi email efektif: dasbor Super Admin bila sudah diatur, selain itu env. */
export async function emailSettings(): Promise<{ source: 'dashboard' | 'env'; provider: EmailProvider; get: (k: string) => string | undefined }> {
  const i = await getIntegration('email');
  if (i) return { source: 'dashboard', provider: i.provider as EmailProvider, get: (k) => i.secrets[k] || i.config[k] || undefined };
  return { source: 'env', provider: emailProvider(), get: env };
}

export async function sendEmail(m: EmailMessage): Promise<SendResult> {
  return sendEmailWith(await emailSettings(), m);
}

/** Kirim dengan konfigurasi tertentu (dipakai juga oleh "Kirim email uji" sebelum konfigurasi disimpan). */
export async function sendEmailWith(s: { provider: string; get: (k: string) => string | undefined }, m: EmailMessage): Promise<SendResult> {
  const p = s.provider;
  const env = s.get;
  const from = env('EMAIL_FROM') ?? 'RAVE <no-reply@rave.local>';
  const atts = m.attachments ?? [];
  if (atts.length > 3 || atts.reduce((n, a) => n + a.content.length, 0) > EMAIL_ATTACHMENT_MAX_BYTES) throw new DeliveryError('lampiran email terlalu besar', false);
  const safeName = (n: string) => n.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 100) || 'lampiran';
  switch (p) {
    case 'log':
      // Subjek & isi TIDAK dicatat: subjek OTP memuat kodenya ("123456 adalah kode masuk RAVE") — log produksi tidak boleh berisi kode.
      logger.info({ channel: 'email', to: mask(m.to), tag: m.tag, ...(atts.length ? { attachments: atts.length } : {}) }, 'email (adapter log — tidak dikirim)');
      return { provider: 'log' };
    case 'resend': {
      const r = await http('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env('RESEND_API_KEY')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html, tags: m.tag ? [{ name: 'category', value: m.tag }] : undefined,
          attachments: atts.length ? atts.map((a) => ({ filename: safeName(a.filename), content: a.content.toString('base64') })) : undefined }),
      });
      return { provider: p, id: r.id };
    }
    case 'mailgun': {
      const base = env('MAILGUN_BASE_URL') ?? 'https://api.mailgun.net';
      // Tanpa lampiran tetap form-encoded (perilaku lama); lampiran butuh multipart.
      const form: URLSearchParams | FormData = atts.length ? new FormData() : new URLSearchParams();
      form.set('from', from);
      form.set('to', m.to);
      form.set('subject', m.subject);
      form.set('text', m.text);
      if (m.html) form.set('html', m.html);
      if (m.tag) form.set('o:tag', m.tag);
      if (form instanceof FormData) for (const a of atts) form.append('attachment', new Blob([new Uint8Array(a.content)], { type: a.contentType }), safeName(a.filename));
      const r = await http(`${base}/v3/${env('MAILGUN_DOMAIN')}/messages`, {
        method: 'POST',
        headers: { authorization: 'Basic ' + Buffer.from(`api:${env('MAILGUN_API_KEY')}`).toString('base64') },
        body: form,
      });
      return { provider: p, id: r.id };
    }
    case 'postmark': {
      const r = await http('https://api.postmarkapp.com/email', {
        method: 'POST',
        headers: { 'x-postmark-server-token': env('POSTMARK_SERVER_TOKEN')!, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ From: from, To: m.to, Subject: m.subject, TextBody: m.text, HtmlBody: m.html, Tag: m.tag, MessageStream: 'outbound',
          Attachments: atts.length ? atts.map((a) => ({ Name: safeName(a.filename), Content: a.content.toString('base64'), ContentType: a.contentType })) : undefined }),
      });
      return { provider: p, id: r.MessageID };
    }
    case 'webhook': {
      const r = await signedWebhook(env('EMAIL_WEBHOOK_URL')!, { type: 'email', from, ...m, attachments: atts.length ? atts.map((a) => ({ filename: safeName(a.filename), content_type: a.contentType, content_base64: a.content.toString('base64') })) : undefined }, env('MESSAGING_WEBHOOK_SECRET'));
      return { provider: p, id: r.id };
    }
    default:
      throw new DeliveryError(`EMAIL_PROVIDER tidak dikenal: ${p}`, false);
  }
}

/** Konfigurasi WhatsApp efektif: dasbor Super Admin bila sudah diatur, selain itu env (pola sama dengan email). */
export async function whatsappSettings(): Promise<{ source: 'dashboard' | 'env'; provider: WhatsAppProvider; get: (k: string) => string | undefined }> {
  const i = await getIntegration('whatsapp');
  if (i) return { source: 'dashboard', provider: i.provider as WhatsAppProvider, get: (k) => i.secrets[k] || i.config[k] || undefined };
  return { source: 'env', provider: whatsappProvider(), get: env };
}

export async function sendWhatsApp(m: WhatsAppMessage): Promise<SendResult> {
  return sendWhatsAppWith(await whatsappSettings(), m);
}

/** Parameter templat Meta tidak boleh memuat baris baru/tab atau >4 spasi beruntun, dan tidak boleh kosong. */
const tplParam = (s: string, max = 900) => ({ type: 'text', text: s.replace(/[\r\n\t]+/g, ' ').replace(/ {5,}/g, '    ').trim().slice(0, max) || '-' });

/** Kirim dengan konfigurasi tertentu (dipakai juga oleh "Kirim pesan uji" sebelum/ sesudah disimpan). */
export async function sendWhatsAppWith(s: { provider: string; get: (k: string) => string | undefined }, m: WhatsAppMessage): Promise<SendResult> {
  const p = s.provider;
  const get = s.get;
  const phone = normalizePhone(m.to);
  // Nomor di luar batas E.164 = data salah, bukan gangguan sementara → permanen (tidak diulang).
  if (!phone) throw new DeliveryError('nomor WhatsApp tidak valid', false);
  const to = phone.digits;
  switch (p) {
    case 'log':
      logger.info({ channel: 'whatsapp', to: mask(phone.e164), otp: !!m.otpCode }, 'whatsapp (adapter log — tidak dikirim)');
      return { provider: 'log' };
    case 'meta': {
      const token = get('WA_ACCESS_TOKEN');
      const phoneId = get('WA_PHONE_NUMBER_ID');
      if (!token || !phoneId) throw new DeliveryError('WhatsApp (meta) belum dikonfigurasi: Phone Number ID / access token kosong', false);
      const lang = m.lang === 'en' && get('WA_TEMPLATE_LANG_EN') ? get('WA_TEMPLATE_LANG_EN')! : (get('WA_TEMPLATE_LANG') ?? 'id');
      const notifyTpl = get('WA_NOTIFY_TEMPLATE');
      let payload: object;
      if (m.otpCode) {
        payload = {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: get('WA_OTP_TEMPLATE') ?? 'rave_otp',
            language: { code: lang },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: m.otpCode }] },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: m.otpCode }] },
            ],
          },
        };
      } else if (m.notify && notifyTpl) {
        payload = {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: notifyTpl,
            language: { code: lang },
            components: [{ type: 'body', parameters: [tplParam(m.notify.title, 200), tplParam(m.notify.body, 900), tplParam(m.notify.link ?? '-', 500)] }],
          },
        };
      } else payload = { messaging_product: 'whatsapp', to, type: 'text', text: { body: m.text } };
      let res: Response;
      try {
        res = await fetch(graphUrl(`${phoneId}/messages`), {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e: any) {
        throw new DeliveryError(`provider tidak terjangkau: ${String(e?.message ?? e).split(token).join('***')}`, true);
      }
      const text = await res.text();
      if (!res.ok) {
        const g = parseGraphError(res.status, text, token);
        logger.warn({ channel: 'whatsapp', provider: 'meta', to: mask(phone.e164), status: g.status, code: g.code, subcode: g.subcode, retryable: g.retryable }, 'whatsapp ditolak provider');
        throw new DeliveryError(`provider HTTP ${g.status}${g.code ? ` (code ${g.code})` : ''}: ${g.message}`, g.retryable);
      }
      let r: any = {};
      try {
        r = text ? JSON.parse(text) : {};
      } catch {
        /* respons 2xx tak terduga: dianggap terkirim tanpa id */
      }
      return { provider: p, id: r.messages?.[0]?.id };
    }
    case 'webhook': {
      const url = get('WHATSAPP_WEBHOOK_URL');
      if (!url) throw new DeliveryError('WhatsApp (webhook) belum dikonfigurasi: URL kosong', false);
      const r = await signedWebhook(url, { type: 'whatsapp', ...m, to }, get('WHATSAPP_WEBHOOK_SECRET') ?? get('MESSAGING_WEBHOOK_SECRET'));
      return { provider: p, id: r.id };
    }
    default:
      throw new DeliveryError(`WHATSAPP_PROVIDER tidak dikenal: ${p}`, false);
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Email sederhana bermerek RAVE (teks + HTML inline-style, aman untuk klien email). */
/** Nama platform di email (logo & footer) mengikuti pengaturan `general.platform_name`; kosong → 'RAVE'. */
function emailBrand(): string {
  const n = String(settings.get<string>('general.platform_name') ?? '').trim();
  return n || 'RAVE';
}

export function brandedEmail(opts: { heading: string; lines: string[]; code?: string; cta?: { label: string; url: string }; footer?: string }) {
  const brand = emailBrand();
  // Tagline RAVE hanya untuk nama bawaan; nama platform lain tampil apa adanya (tanpa mengklaim singkatan RAVE).
  const defaultFooter = brand === 'RAVE' ? 'RAVE — Rolliemonkie Audio Visual Experiment' : brand;
  const text = [opts.heading, '', ...opts.lines, ...(opts.code ? ['', opts.code] : []), ...(opts.cta ? ['', `${opts.cta.label}: ${opts.cta.url}`] : []), '', opts.footer ?? defaultFooter].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f2ee;font-family:Arial,Helvetica,sans-serif;color:#181818">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-top:4px solid #f4c21f;border-bottom:4px solid #5b2a6e">
<tr><td style="padding:28px 28px 8px;font-size:22px;font-weight:800;letter-spacing:.04em">${esc(brand)}</td></tr>
<tr><td style="padding:8px 28px;font-size:18px;font-weight:700">${esc(opts.heading)}</td></tr>
${opts.lines.map((l) => `<tr><td style="padding:4px 28px;font-size:14px;line-height:1.5;color:#3b3640">${esc(l)}</td></tr>`).join('')}
${opts.code ? `<tr><td style="padding:20px 28px"><div style="display:inline-block;background:#181818;color:#f4c21f;font-size:30px;font-weight:800;letter-spacing:.3em;padding:12px 18px">${esc(opts.code)}</div></td></tr>` : ''}
${opts.cta ? `<tr><td style="padding:16px 28px"><a href="${esc(opts.cta.url)}" style="background:#5b2a6e;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 18px;display:inline-block">${esc(opts.cta.label)}</a></td></tr>` : ''}
<tr><td style="padding:20px 28px 28px;font-size:12px;color:#6b6570">${esc(opts.footer ?? defaultFooter)}</td></tr>
</table></td></tr></table></body></html>`;
  return { text, html };
}
