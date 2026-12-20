import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settings } from './settings.js';
import { brandedEmail, DeliveryError, messagingStatus, sendEmail, sendEmailWith, sendWhatsApp, setMessagingLogger, whatsappSettings } from './messaging.js';
import { invalidateIntegration, setIntegrationLoader } from './integrations.js';

const KEYS = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'MAILGUN_API_KEY', 'MAILGUN_DOMAIN', 'POSTMARK_SERVER_TOKEN', 'EMAIL_WEBHOOK_URL', 'WHATSAPP_PROVIDER', 'WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN', 'WHATSAPP_WEBHOOK_URL', 'WA_GRAPH_BASE_URL', 'MESSAGING_WEBHOOK_SECRET'];
const saved: Record<string, string | undefined> = {};
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'msg_1', messages: [{ id: 'wamid.1' }] }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  setMessagingLogger({ info: () => {}, warn: () => {} });
  // Tanpa konfigurasi dasbor → env.
  setIntegrationLoader(async () => null);
  invalidateIntegration();
});
afterEach(() => {
  for (const k of KEYS) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
  vi.unstubAllGlobals();
});

describe('messaging', () => {
  it('default log: tidak memanggil jaringan dan dilaporkan belum siap', async () => {
    expect(await sendEmail({ to: 'a@b.co', subject: 's', text: 't' })).toEqual({ provider: 'log' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(messagingStatus().ready).toBe(false);
  });

  it('resend: POST JSON dengan bearer key', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'RAVE <no-reply@x.id>', RESEND_API_KEY: 're_test' });
    expect(messagingStatus()).toMatchObject({ email: 'resend', ready: true, missing: [] });
    const r = await sendEmail({ to: 'fan@x.id', subject: 'Kode', text: '123456', tag: 'otp' });
    expect(r).toEqual({ provider: 'resend', id: 'msg_1' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as any).authorization).toBe('Bearer re_test');
    expect(JSON.parse(init.body as string)).toMatchObject({ from: 'RAVE <no-reply@x.id>', to: ['fan@x.id'], subject: 'Kode' });
  });

  it('mailgun: form-encoded dengan basic auth ke domain', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'mailgun', EMAIL_FROM: 'x@y.id', MAILGUN_API_KEY: 'k', MAILGUN_DOMAIN: 'mg.y.id' });
    await sendEmail({ to: 'fan@x.id', subject: 'S', text: 'T' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.mailgun.net/v3/mg.y.id/messages');
    expect((init.headers as any).authorization).toBe('Basic ' + Buffer.from('api:k').toString('base64'));
    expect(String(init.body)).toContain('to=fan%40x.id');
  });

  it('lampiran: resend base64, postmark Attachments, mailgun multipart, log tidak mengirim; batas ukuran', async () => {
    const att = [{ filename: 'INV/PRM 1.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-x') }];
    Object.assign(process.env, { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'x@y.id', RESEND_API_KEY: 'k' });
    await sendEmail({ to: 'a@b.id', subject: 'S', text: 'T', attachments: att });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).attachments).toEqual([{ filename: 'INV_PRM_1.pdf', content: Buffer.from('%PDF-x').toString('base64') }]);
    Object.assign(process.env, { EMAIL_PROVIDER: 'postmark', POSTMARK_SERVER_TOKEN: 't' });
    await sendEmail({ to: 'a@b.id', subject: 'S', text: 'T', attachments: att });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).Attachments[0]).toMatchObject({ Name: 'INV_PRM_1.pdf', ContentType: 'application/pdf' });
    Object.assign(process.env, { EMAIL_PROVIDER: 'mailgun', MAILGUN_API_KEY: 'k', MAILGUN_DOMAIN: 'mg.y.id' });
    await sendEmail({ to: 'a@b.id', subject: 'S', text: 'T', attachments: att });
    const form = fetchMock.mock.calls[2]![1].body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get('attachment') as File).name).toBe('INV_PRM_1.pdf');
    process.env.EMAIL_PROVIDER = 'log';
    const n = fetchMock.mock.calls.length;
    expect(await sendEmail({ to: 'a@b.id', subject: 'S', text: 'T', attachments: att })).toEqual({ provider: 'log' });
    expect(fetchMock.mock.calls.length).toBe(n);
    const big = [{ filename: 'x.pdf', contentType: 'application/pdf', content: Buffer.alloc(9 * 1024 * 1024) }];
    await expect(sendEmail({ to: 'a@b.id', subject: 'S', text: 'T', attachments: big })).rejects.toMatchObject({ retryable: false });
  });

  it('konfigurasi tidak lengkap terdeteksi', () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'postmark', WHATSAPP_PROVIDER: 'meta' });
    const s = messagingStatus();
    expect(s.ready).toBe(false);
    expect(s.missing).toEqual(expect.arrayContaining(['EMAIL_FROM', 'POSTMARK_SERVER_TOKEN', 'WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN']));
  });

  it('HTTP 5xx/429 = dapat dicoba ulang; 4xx lain = permanen', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'x@y.id', RESEND_API_KEY: 'k' });
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    await expect(sendEmail({ to: 'a@b.co', subject: 's', text: 't' })).rejects.toMatchObject({ retryable: true });
    fetchMock.mockResolvedValueOnce(new Response('bad', { status: 422 }));
    const e = await sendEmail({ to: 'a@b.co', subject: 's', text: 't' }).catch((x) => x);
    expect(e).toBeInstanceOf(DeliveryError);
    expect(e.retryable).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(sendEmail({ to: 'a@b.co', subject: 's', text: 't' })).rejects.toMatchObject({ retryable: true });
  });

  it('whatsapp meta: OTP lewat templat autentikasi, nomor tanpa simbol', async () => {
    Object.assign(process.env, { WHATSAPP_PROVIDER: 'meta', WA_PHONE_NUMBER_ID: '123', WA_ACCESS_TOKEN: 'tok' });
    const r = await sendWhatsApp({ to: '+62 812-3456-7890', text: 'x', otpCode: '654321' });
    expect(r).toEqual({ provider: 'meta', id: 'wamid.1' });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ to: '6281234567890', type: 'template' });
    expect(JSON.stringify(body)).toContain('654321');
  });

  it('webhook: body ditandatangani HMAC dengan timestamp', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'webhook', EMAIL_FROM: 'x@y.id', EMAIL_WEBHOOK_URL: 'https://relay.example/send', MESSAGING_WEBHOOK_SECRET: 'relay-secret' });
    await sendEmail({ to: 'a@b.co', subject: 's', text: 't' });
    const h = fetchMock.mock.calls[0]![1].headers as Record<string, string>;
    expect(h['x-rave-timestamp']).toMatch(/^\d+$/);
    expect(h['x-rave-signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('konfigurasi dasbor menang atas env', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'env@x.id', RESEND_API_KEY: 'env_key' });
    setIntegrationLoader(async () => ({ kind: 'email', provider: 'postmark', config: { EMAIL_FROM: 'dash@x.id' }, secrets: { POSTMARK_SERVER_TOKEN: 'pm_tok' }, updated_at: '' }));
    invalidateIntegration();
    await sendEmail({ to: 'a@b.co', subject: 's', text: 't' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.postmarkapp.com/email');
    expect((init.headers as any)['x-postmark-server-token']).toBe('pm_tok');
    expect(JSON.parse(init.body as string).From).toBe('dash@x.id');
  });

  it('brandedEmail meng-escape HTML dan memuat kode', () => {
    const m = brandedEmail({ heading: '<b>Hai</b>', lines: ['a & b'], code: '123456' });
    expect(m.html).toContain('&lt;b&gt;Hai&lt;/b&gt;');
    expect(m.html).toContain('a &amp; b');
    expect(m.text).toContain('123456');
  });

  describe('brandedEmail mengikuti general.platform_name (issue #22)', () => {
    const KEY = 'general.platform_name';
    const original = settings.get<string>(KEY);
    afterEach(() => settings.apply({ [KEY]: original }));

    it('nama bawaan RAVE: logo & footer memakai tagline lengkap', () => {
      settings.apply({ [KEY]: 'RAVE' });
      const m = brandedEmail({ heading: 'Hai', lines: ['x'] });
      expect(m.html).toContain('>RAVE</td>');
      expect(m.text).toContain('RAVE — Rolliemonkie Audio Visual Experiment');
    });

    it('nama diganti: logo & footer ikut, tagline RAVE tidak muncul', () => {
      settings.apply({ [KEY]: 'Gema Musik' });
      const m = brandedEmail({ heading: 'Hai', lines: ['x'] });
      expect(m.html).toContain('>Gema Musik</td>');
      expect(m.text.trimEnd().endsWith('Gema Musik')).toBe(true);
      expect(m.text + m.html).not.toContain('Rolliemonkie');
    });

    it('nama kosong/spasi → kembali ke RAVE; footer eksplisit tetap menang', () => {
      settings.apply({ [KEY]: '   ' });
      expect(brandedEmail({ heading: 'Hai', lines: [] }).html).toContain('>RAVE</td>');
      settings.apply({ [KEY]: 'Gema Musik' });
      expect(brandedEmail({ heading: 'Hai', lines: [], footer: 'Abaikan email ini.' }).text).toContain('Abaikan email ini.');
    });

    it('nama platform di-escape di HTML', () => {
      settings.apply({ [KEY]: '<i>X</i> & Y' });
      const m = brandedEmail({ heading: 'Hai', lines: [] });
      expect(m.html).toContain('&lt;i&gt;X&lt;/i&gt; &amp; Y');
      expect(m.html).not.toContain('<i>X</i>');
    });
  });
});

describe('adapter email log', () => {
  it('tidak mencatat subjek/isi (kode OTP tidak boleh masuk log)', async () => {
    const logged: string[] = [];
    setMessagingLogger({ info: (o, m) => logged.push(JSON.stringify(o) + m), warn: (o, m) => logged.push(JSON.stringify(o) + m) });
    await sendEmailWith({ provider: 'log', get: () => undefined }, { to: 'user@example.com', subject: '482913 adalah kode masuk RAVE', text: 'kode 482913', html: '<b>482913</b>', tag: 'otp' });
    expect(logged.length).toBe(1);
    expect(logged.join('')).not.toContain('482913');
  });

  it('relay webhook tanpa secret eksplisit ditolak permanen (tidak jatuh ke INTERNAL_SERVICE_SECRET), tanpa panggilan jaringan', async () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'webhook', EMAIL_FROM: 'x@y.id', EMAIL_WEBHOOK_URL: 'https://relay.example/send' });
    const e = await sendEmail({ to: 'a@b.co', subject: 's', text: 't' }).catch((x) => x);
    expect(e).toBeInstanceOf(DeliveryError);
    expect(e.retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('whatsapp dasbor + normalisasi + galat', () => {
    const dash = (provider: string, config: Record<string, string>, secrets: Record<string, string> = {}) => {
      setIntegrationLoader(async () => ({ kind: 'whatsapp', provider, config, secrets, updated_at: '' }));
      invalidateIntegration();
    };

    it('konfigurasi dasbor menang atas env; tanpa dasbor → env', async () => {
      Object.assign(process.env, { WHATSAPP_PROVIDER: 'meta', WA_PHONE_NUMBER_ID: 'env_id', WA_ACCESS_TOKEN: 'env_tok' });
      expect(await whatsappSettings()).toMatchObject({ source: 'env', provider: 'meta' });
      await sendWhatsApp({ to: '081234567890', text: 'x', otpCode: '111111' });
      expect(fetchMock.mock.calls[0]![0]).toBe('https://graph.facebook.com/v21.0/env_id/messages');

      dash('meta', { WA_PHONE_NUMBER_ID: '999', WA_OTP_TEMPLATE: 'tpl_dash', WA_TEMPLATE_LANG: 'en_US' }, { WA_ACCESS_TOKEN: 'dash_tok' });
      expect((await whatsappSettings()).source).toBe('dashboard');
      await sendWhatsApp({ to: '081234567890', text: 'x', otpCode: '222222' });
      const [url, init] = fetchMock.mock.calls[1]!;
      expect(url).toBe('https://graph.facebook.com/v21.0/999/messages');
      expect((init.headers as any).authorization).toBe('Bearer dash_tok');
      expect(JSON.parse(init.body as string).template).toMatchObject({ name: 'tpl_dash', language: { code: 'en_US' } });
    });

    it('dasbor provider log menimpa env meta (tidak memanggil jaringan)', async () => {
      Object.assign(process.env, { WHATSAPP_PROVIDER: 'meta', WA_PHONE_NUMBER_ID: '1', WA_ACCESS_TOKEN: 't' });
      dash('log', {});
      expect(await sendWhatsApp({ to: '081234567890', text: 'x' })).toEqual({ provider: 'log' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('nomor lokal 08xx dikirim sebagai 628xx; nomor tak valid = galat permanen tanpa panggilan jaringan', async () => {
      dash('meta', { WA_PHONE_NUMBER_ID: '1' }, { WA_ACCESS_TOKEN: 't' });
      await sendWhatsApp({ to: '0812-3456-7890', text: 'x', otpCode: '123456' });
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string).to).toBe('6281234567890');
      const e = await sendWhatsApp({ to: '0812', text: 'x' }).catch((x) => x);
      expect(e).toBeInstanceOf(DeliveryError);
      expect(e.retryable).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('galat Graph: 429/5xx/kode laju = sementara; 131026, 401, 400 lain = permanen; token tak bocor di pesan', async () => {
      dash('meta', { WA_PHONE_NUMBER_ID: '1' }, { WA_ACCESS_TOKEN: 'EAAGsecret' });
      const fail = async (status: number, error: object) => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status }));
        return sendWhatsApp({ to: '081234567890', text: 'x', otpCode: '123456' }).catch((x) => x as DeliveryError);
      };
      expect(await fail(429, { code: 4, message: 'rate' })).toMatchObject({ retryable: true });
      expect(await fail(503, { message: 'down' })).toMatchObject({ retryable: true });
      expect(await fail(400, { code: 130429, message: 'throughput' })).toMatchObject({ retryable: true });
      expect(await fail(400, { code: 131026, message: 'Message undeliverable' })).toMatchObject({ retryable: false });
      const unauth: any = await fail(401, { code: 190, message: 'Invalid token EAAGsecret' });
      expect(unauth.retryable).toBe(false);
      expect(unauth.message).not.toContain('EAAGsecret');
      const withPhone: any = await fail(400, { code: 131026, message: 'Recipient 6281234567890 is not a WhatsApp user' });
      expect(withPhone.message).not.toContain('6281234567890');
      expect(withPhone.message).toContain('7890');
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET EAAGsecret'));
      const net = await sendWhatsApp({ to: '081234567890', text: 'x' }).catch((x) => x);
      expect(net.retryable).toBe(true);
      expect(net.message).not.toContain('EAAGsecret');
    });

    it('meta tanpa kredensial = galat permanen; Graph dapat dialihkan lewat env hanya untuk uji', async () => {
      dash('meta', {}, {});
      const e = await sendWhatsApp({ to: '081234567890', text: 'x' }).catch((x) => x);
      expect(e.retryable).toBe(false);
      process.env.WA_GRAPH_BASE_URL = 'http://127.0.0.1:9/';
      dash('meta', { WA_PHONE_NUMBER_ID: '5' }, { WA_ACCESS_TOKEN: 't' });
      await sendWhatsApp({ to: '081234567890', text: 'x' });
      expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:9/v21.0/5/messages');
    });

    it('notifikasi: templat bila dikonfigurasi (parameter tanpa baris baru), selain itu pesan bebas; bahasa Inggris memakai kode bahasa EN', async () => {
      dash('meta', { WA_PHONE_NUMBER_ID: '1', WA_NOTIFY_TEMPLATE: 'rave_notifikasi', WA_TEMPLATE_LANG_EN: 'en' }, { WA_ACCESS_TOKEN: 't' });
      await sendWhatsApp({ to: '081234567890', text: 'fallback', lang: 'en', notify: { title: 'Judul\nbaris', body: 'Isi\t\tpesan', link: 'https://rave.id/x' } });
      const t = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(t.type).toBe('template');
      expect(t.template).toMatchObject({ name: 'rave_notifikasi', language: { code: 'en' } });
      expect(t.template.components[0].parameters.map((p: any) => p.text)).toEqual(['Judul baris', 'Isi pesan', 'https://rave.id/x']);
      dash('meta', { WA_PHONE_NUMBER_ID: '1' }, { WA_ACCESS_TOKEN: 't' });
      await sendWhatsApp({ to: '081234567890', text: 'halo', notify: { title: 'J', body: 'B' } });
      expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toMatchObject({ type: 'text', text: { body: 'halo' } });
    });

    it('webhook BSP: URL & secret dari dasbor; tanda tangan memakai secret dasbor', async () => {
      dash('webhook', { WHATSAPP_WEBHOOK_URL: 'https://bsp.example/send' }, { WHATSAPP_WEBHOOK_SECRET: 'bsp-secret' });
      await sendWhatsApp({ to: '081234567890', text: 'x', otpCode: '1' });
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('https://bsp.example/send');
      const h = init.headers as Record<string, string>;
      const { createHmac } = await import('node:crypto');
      expect(h['x-rave-signature']).toBe(createHmac('sha256', 'bsp-secret').update(`${h['x-rave-timestamp']}.${init.body}`).digest('hex'));
      expect(JSON.parse(init.body as string).to).toBe('6281234567890');
    });
  });
});
