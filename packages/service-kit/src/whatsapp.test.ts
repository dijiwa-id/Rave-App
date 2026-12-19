import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainGraphError, maskPhone, redactPhones, normalizePhone, parseGraphError, parseMetaStatuses, safeEqual, testWhatsAppMeta, verifyMetaSignature } from './whatsapp.js';

const sign = (body: string, secret: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

describe('normalizePhone', () => {
  it('08xx → +628xx; simbol dibuang; sama dengan normalizeDestination iam', () => {
    expect(normalizePhone('0812-3456-7890')).toEqual({ e164: '+6281234567890', digits: '6281234567890' });
    expect(normalizePhone('+62 812 3456 7890')?.e164).toBe('+6281234567890');
    expect(normalizePhone('6281234567890')?.e164).toBe('+6281234567890');
    expect(normalizePhone('0062 812 3456 7890')?.e164).toBe('+6281234567890');
    expect(normalizePhone('+65 9123 4567')?.e164).toBe('+6591234567');
  });
  it('menolak terlalu pendek/panjang/bukan nomor', () => {
    expect(normalizePhone('0812')).toBeNull();
    expect(normalizePhone('+62812345678901234')).toBeNull();
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('')).toBeNull();
  });
  it('maskPhone hanya menyisakan 4 digit terakhir', () => {
    expect(maskPhone('+6281234567890')).toBe('*********7890');
  });
});

describe('verifyMetaSignature', () => {
  const body = '{"entry":[]}';
  it('tanda tangan benar lolos; body diubah / secret salah / format salah / kosong ditolak', () => {
    expect(verifyMetaSignature(body, sign(body, 's3cret'), 's3cret')).toBe(true);
    expect(verifyMetaSignature(Buffer.from(body), sign(body, 's3cret'), 's3cret')).toBe(true);
    expect(verifyMetaSignature(body + ' ', sign(body, 's3cret'), 's3cret')).toBe(false);
    expect(verifyMetaSignature(body, sign(body, 'lain'), 's3cret')).toBe(false);
    expect(verifyMetaSignature(body, 'sha256=zz', 's3cret')).toBe(false);
    expect(verifyMetaSignature(body, sign(body, 's3cret').replace('sha256=', 'sha1='), 's3cret')).toBe(false);
    expect(verifyMetaSignature(body, undefined, 's3cret')).toBe(false);
    expect(verifyMetaSignature(body, sign(body, 's3cret'), undefined)).toBe(false);
    expect(verifyMetaSignature(body, sign(body, ''), '')).toBe(false);
  });
  it('safeEqual', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
    expect(safeEqual('', '')).toBe(false);
  });
});

describe('parseMetaStatuses', () => {
  const payload = (statuses: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', statuses } }] }] });
  it('mengambil status, memasking penerima, tidak membawa isi pesan', () => {
    const ev = parseMetaStatuses(
      payload([
        { id: 'wamid.A', status: 'delivered', timestamp: '1766100000', recipient_id: '6281234567890', conversation: { id: 'c' } },
        { id: 'wamid.B', status: 'failed', timestamp: '1766100001', recipient_id: '6281111111111', errors: [{ code: 131026, title: 'Message undeliverable' }] },
        { id: 'wamid.C', status: 'aneh' },
        { status: 'sent' },
      ]),
    );
    expect(ev).toHaveLength(2);
    expect(ev[0]).toMatchObject({ wamid: 'wamid.A', status: 'delivered', recipient: '*********7890', errorCode: null });
    expect(ev[0]!.at).toBe(new Date(1766100000 * 1000).toISOString());
    expect(ev[1]).toMatchObject({ status: 'failed', errorCode: 131026, errorTitle: 'Message undeliverable' });
    expect(JSON.stringify(ev)).not.toContain('6281234567890');
  });
  it('muatan tak dikenal → kosong (pesan masuk pengguna diabaikan)', () => {
    expect(parseMetaStatuses(null)).toEqual([]);
    expect(parseMetaStatuses({ entry: [{ changes: [{ value: { messages: [{ text: { body: 'halo' } }] } }] }] })).toEqual([]);
  });
});

describe('PDP & ketahanan parser', () => {
  it('redactPhones menyamarkan deretan 8–15 digit, bukan angka pendek', () => {
    expect(redactPhones('to +6281234567890 failed code 131026')).toBe('to *********7890 failed code 131026');
    expect(redactPhones('nomor 081234567890 gagal')).not.toContain('081234567890');
    expect(redactPhones('kode 131026, 4 percobaan')).toBe('kode 131026, 4 percobaan');
  });
  it('judul galat pada status failed disamarkan', () => {
    const ev = parseMetaStatuses({ entry: [{ changes: [{ value: { statuses: [{ id: 'w', status: 'failed', timestamp: '1', errors: [{ code: 1, title: 'Gagal ke 6281234567890' }] }] } }] }] });
    expect(ev[0]!.errorTitle).not.toContain('6281234567890');
  });
  it('timestamp rusak/di luar rentang tidak menggagalkan batch (fallback sekarang)', () => {
    const mk = (timestamp: unknown, id: string) => ({ id, status: 'sent', timestamp, recipient_id: '6281234567890' });
    const ev = parseMetaStatuses({ entry: [{ changes: [{ value: { statuses: [mk('abc', 'a'), mk('1e20', 'b'), mk(99999999999999999, 'c'), mk(undefined, 'd'), mk('1766100000', 'e')] } }] }] });
    expect(ev.map((e) => e.wamid)).toEqual(['a', 'b', 'c', 'd', 'e']);
    for (const e of ev.slice(0, 4)) expect(Math.abs(Date.parse(e.at) - Date.now())).toBeLessThan(5000);
    expect(ev[4]!.at).toBe(new Date(1766100000_000).toISOString());
  });
});

describe('parseGraphError', () => {
  it('nomor di pesan galat disamarkan', () => {
    expect(parseGraphError(400, JSON.stringify({ error: { code: 131026, message: 'Recipient 6281234567890 invalid' } })).message).not.toContain('6281234567890');
  });
  it('429/5xx dan kode laju = sementara; 400/401/403/404 lain = permanen; token disamarkan', () => {
    expect(parseGraphError(429, '{}').retryable).toBe(true);
    expect(parseGraphError(503, 'x').retryable).toBe(true);
    expect(parseGraphError(400, JSON.stringify({ error: { code: 130429, message: 'rate' } })).retryable).toBe(true);
    expect(parseGraphError(400, JSON.stringify({ error: { code: 131056, message: 'pair rate' } })).retryable).toBe(true);
    expect(parseGraphError(400, JSON.stringify({ error: { code: 131026, message: 'undeliverable' } })).retryable).toBe(false);
    expect(parseGraphError(401, JSON.stringify({ error: { code: 190, message: 'bad' } })).retryable).toBe(false);
    expect(parseGraphError(403, '{}').retryable).toBe(false);
    expect(parseGraphError(404, 'not json').retryable).toBe(false);
    expect(parseGraphError(401, JSON.stringify({ error: { message: 'Invalid OAuth access token EAAGsecretTOKEN123' } }), 'EAAGsecretTOKEN123').message).not.toContain('EAAGsecretTOKEN123');
  });
  it('penjelasan 401/403/404 berbeda dan dwibahasa', () => {
    const t401 = explainGraphError(parseGraphError(401, '{}'), 'nomor');
    const t403 = explainGraphError(parseGraphError(403, '{}'), 'nomor');
    const t404 = explainGraphError(parseGraphError(404, '{}'), 'nomor');
    expect(t401.id).toContain('401');
    expect(t403.id).toContain('whatsapp_business_messaging');
    expect(t404.id).toContain('Phone Number ID');
    expect(t404.en).toContain('Phone Number ID');
    expect(new Set([t401.id, t403.id, t404.id]).size).toBe(3);
  });
});

describe('testWhatsAppMeta (Graph tiruan)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const cfg = (extra: Record<string, string> = {}) => (k: string) => ({ WA_PHONE_NUMBER_ID: '111', WA_ACCESS_TOKEN: 'EAAGtoken', WA_WABA_ID: '222', WA_OTP_TEMPLATE: 'rave_otp', WA_APP_SECRET: 's', WA_VERIFY_TOKEN: 'v', ...extra })[k];
  const stub = (routes: (url: string) => [number, unknown]) => {
    const f = vi.fn(async (url: string, init: RequestInit) => {
      expect((init.headers as any).authorization).toBe('Bearer EAAGtoken'); // token lewat header, bukan URL
      expect(url).not.toContain('EAAGtoken');
      const [status, body] = routes(url);
      return new Response(JSON.stringify(body), { status });
    });
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('nomor aktif + templat APPROVED → ok, memuat nama tampilan & quality', async () => {
    stub((u) => (u.includes('/message_templates') ? [200, { data: [{ name: 'rave_otp', language: 'id', status: 'APPROVED', category: 'AUTHENTICATION' }] }] : [200, { display_phone_number: '+62 811-0000', verified_name: 'RAVE', quality_rating: 'GREEN', status: 'CONNECTED' }]));
    const r = await testWhatsAppMeta(cfg());
    expect(r.ok).toBe(true);
    expect(r.message).toContain('RAVE');
    expect(r.message).toContain('GREEN');
    expect(r.message).toContain('APPROVED');
    expect(r.message_en).toContain('display name');
  });
  it('templat PENDING / tidak ada → ok=false', async () => {
    stub((u) => (u.includes('/message_templates') ? [200, { data: [{ language: 'id', status: 'PENDING' }] }] : [200, { quality_rating: 'GREEN', status: 'CONNECTED' }]));
    const p = await testWhatsAppMeta(cfg());
    expect(p.ok).toBe(false);
    expect(p.message).toContain('PENDING');
    stub((u) => (u.includes('/message_templates') ? [200, { data: [] }] : [200, { status: 'CONNECTED' }]));
    expect((await testWhatsAppMeta(cfg())).message).toContain('TIDAK ADA');
  });
  it('bahasa Inggris dikonfigurasi tetapi templatnya belum ada → gagal', async () => {
    stub((u) => (u.includes('/message_templates') ? [200, { data: [{ language: 'id', status: 'APPROVED', category: 'AUTHENTICATION' }] }] : [200, { status: 'CONNECTED' }]));
    const r = await testWhatsAppMeta(cfg({ WA_TEMPLATE_LANG_EN: 'en' }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('(en): TIDAK ADA');
  });
  it('401 / 403 / 404 pada nomor menghasilkan pesan jelas tanpa membocorkan token', async () => {
    for (const [status, needle] of [[401, '401'], [403, 'whatsapp_business_messaging'], [404, 'Phone Number ID']] as const) {
      stub(() => [status, { error: { message: 'x EAAGtoken y', code: status === 401 ? 190 : status === 403 ? 10 : 100 } }]);
      const r = await testWhatsAppMeta(cfg());
      expect(r.ok).toBe(false);
      expect(r.message).toContain(needle);
      expect(r.message + r.message_en).not.toContain('EAAGtoken');
    }
  });
  it('jaringan putus → gagal terstruktur; tanpa WABA → templat tidak diperiksa tetapi ok', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed EAAGtoken'); });
    const r = await testWhatsAppMeta(cfg());
    expect(r.ok).toBe(false);
    expect(r.message).not.toContain('EAAGtoken');
    stub(() => [200, { quality_rating: 'GREEN', status: 'CONNECTED' }]);
    const n = await testWhatsAppMeta(cfg({ WA_WABA_ID: '' }));
    expect(n.ok).toBe(true);
    expect(n.message).toContain('tidak diperiksa');
  });
});
