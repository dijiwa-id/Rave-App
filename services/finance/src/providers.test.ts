import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateIntegration, setIntegrationLoader } from '@rave/service-kit';
import { mapMidtransStatus, midtransProvider, paymentSettings, PermanentRefundError, ProviderError, testMidtrans, verifyMidtransSignature } from './providers.js';

const SK = 'SB-Mid-server-unit';
const m = midtransProvider({ serverKey: SK, production: false });
let fetchMock: ReturnType<typeof vi.fn>;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setIntegrationLoader(null);
  invalidateIntegration();
});

describe('Midtrans', () => {
  it('signature notifikasi SHA-512 diverifikasi (dan ditolak bila dipalsukan)', () => {
    const n = { order_id: 'inv-1', status_code: '200', gross_amount: '150000.00' };
    const sig = createHash('sha512').update(`inv-1200150000.00${SK}`).digest('hex');
    expect(verifyMidtransSignature({ ...n, signature_key: sig }, SK)).toBe(true);
    expect(verifyMidtransSignature({ ...n, signature_key: sig }, 'kunci-lain')).toBe(false);
    expect(verifyMidtransSignature({ ...n, gross_amount: '1.00', signature_key: sig }, SK)).toBe(false);
    expect(verifyMidtransSignature({ ...n }, SK)).toBe(false);
  });

  it('status transaksi → event internal', () => {
    const base = { order_id: 'inv-1', transaction_id: 'tx1', gross_amount: '150000.00', payment_type: 'qris' };
    expect(mapMidtransStatus({ ...base, transaction_status: 'settlement' })).toMatchObject({ status: 'PAID', amount: 150000, invoiceId: 'inv-1', method: 'qris' });
    expect(mapMidtransStatus({ ...base, transaction_status: 'capture', fraud_status: 'accept' })?.status).toBe('PAID');
    expect(mapMidtransStatus({ ...base, transaction_status: 'capture', fraud_status: 'challenge' })).toBeNull();
    expect(mapMidtransStatus({ ...base, transaction_status: 'pending' })).toBeNull();
    expect(mapMidtransStatus({ ...base, transaction_status: 'expire' })?.status).toBe('FAILED');
    // deny: pembeli masih bisa mencoba kartu/metode lain di Snap yang sama → bukan akhir tagihan.
    expect(mapMidtransStatus({ ...base, transaction_status: 'deny' })).toBeNull();
    expect(mapMidtransStatus({ ...base, transaction_status: 'cancel' })?.status).toBe('FAILED');
    // event id stabil per transaksi+hasil → notifikasi ulang idempoten
    expect(mapMidtransStatus({ ...base, transaction_status: 'settlement' })!.eventId).toBe(mapMidtransStatus({ ...base, transaction_status: 'settlement' })!.eventId);
  });

  it('checkout Snap: basic auth server key, order_id = invoice, URL sandbox', async () => {
    fetchMock.mockResolvedValueOnce(reply(201, { token: 'snap-tok', redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/snap-tok' }));
    const s = await m.createCheckout!({ invoiceId: 'inv-9', amount: 75000, description: 'Tiket Reguler', dueAt: new Date(Date.now() + 15 * 60_000), finishUrl: 'https://rave.id/app/tickets?invoice=inv-9' });
    expect(s.redirectUrl).toContain('snap-tok');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://app.sandbox.midtrans.com/snap/v1/transactions');
    expect((init.headers as any).authorization).toBe('Basic ' + Buffer.from(`${SK}:`).toString('base64'));
    const body = JSON.parse(init.body as string);
    expect(body.transaction_details).toEqual({ order_id: 'inv-9', gross_amount: 75000 });
    expect(body.callbacks.finish).toContain('invoice=inv-9');
    expect(body.expiry.unit).toBe('minute');
  });

  it('kunci ditolak (401) → galat jelas, bukan retry', async () => {
    fetchMock.mockResolvedValueOnce(reply(401, { status_message: 'Unauthorized' }));
    await expect(m.createCheckout!({ invoiceId: 'x', amount: 1, description: 'd', dueAt: new Date(Date.now() + 3600_000) })).rejects.toMatchObject({ retryable: false });
  });

  it('refund: QRIS lewat endpoint direct; VA → PermanentRefundError (transfer manual)', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { status_code: '200', refund_key: 'rf-1' }));
    const ok = await m.requestRefund({ refundId: 'rf-1', invoiceId: 'inv-1', amount: 50000, reason: 'Event batal', payment: { method: 'qris', vaNumber: null, paidAt: null, providerPaymentRef: null } });
    expect(ok).toEqual({ status: 'COMPLETED', providerRef: 'rf-1' });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.sandbox.midtrans.com/v2/inv-1/refund/online/direct');
    await expect(
      m.requestRefund({ refundId: 'rf-2', invoiceId: 'inv-2', amount: 50000, reason: 'x', payment: { method: 'bank_transfer', vaNumber: '123', paidAt: null, providerPaymentRef: null } }),
    ).rejects.toBeInstanceOf(PermanentRefundError);
  });

  describe('uji koneksi: Core API + Snap terpisah', () => {
    const core = (status: number, body: any = {}) => reply(status, body);
    const run = async (c: Response, sn: Response, over: Partial<{ production: boolean; clientKey: string }> = {}) => {
      fetchMock.mockResolvedValueOnce(c).mockResolvedValueOnce(sn);
      return testMidtrans({ serverKey: SK, production: false, clientKey: 'SB-Mid-client-abc', ...over });
    };

    it('Core 404 + Snap 400 → ok, POST body kosong ke Snap', async () => {
      const r = await run(core(200, { status_code: '404' }), core(400, { error_messages: ['transaction_details.order_id is required'] }));
      expect(r.ok).toBe(true);
      expect(r.message).toContain('Core API: OK');
      expect(r.message).toContain('Snap: OK');
      expect(fetchMock.mock.calls[1]![0]).toBe('https://app.sandbox.midtrans.com/snap/v1/transactions');
      expect(fetchMock.mock.calls[1]![1].method).toBe('POST');
      expect(fetchMock.mock.calls[1]![1].body).toBe('{}');
    });

    it('Core OK + Snap 403 → gagal, pesan Midtrans + saran tindakan, ok=false', async () => {
      const r = await run(core(200, { status_code: '404' }), core(403, { error: 'Access denied' }));
      expect(r.ok).toBe(false);
      expect(r.message).toContain('Core API: OK');
      expect(r.message).toContain('Snap: 403 "Access denied"');
      expect(r.message).toContain('Snap Preferences');
    });

    it('401 di keduanya (HTTP 401 dan status_code 401 di badan)', async () => {
      const r = await run(core(200, { status_code: '401', status_message: 'Unauthorized' }), core(401, { error: 'Unauthorized' }));
      expect(r.ok).toBe(false);
      expect(r.message).toContain('Core API: 401');
      expect(r.message).toContain('Snap: 401');
      const r2 = await run(core(401, { error: 'Unauthorized' }), core(401, { error: 'Unauthorized' }), { production: true });
      expect(r2.message).toContain('Core API: 401');
      expect(r2.message).toMatch(/PRODUKSI/);
      expect(fetchMock.mock.calls.at(-2)![0]).toMatch(/^https:\/\/api\.midtrans\.com\/v2\//);
    });

    it('Core 403, 5xx, dan jaringan putus dilaporkan per bagian tanpa melempar', async () => {
      const r = await run(core(403, { error: 'Access denied' }), core(503, {}));
      expect(r.ok).toBe(false);
      expect(r.message).toContain('Core API: 403');
      expect(r.message).toContain('Snap: gagal — Midtrans HTTP 503');
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(core(400, {}));
      const r2 = await testMidtrans({ serverKey: SK, production: false, clientKey: 'SB-Mid-client-abc' });
      expect(r2.ok).toBe(false);
      expect(r2.message).toContain('Core API: gagal');
      expect(r2.message).toContain('Snap: OK');
    });

    it('respons 2xx tak terduga dari Snap bukan "OK"', async () => {
      const r = await run(core(200, { status_code: '404' }), core(201, { token: 't' }));
      expect(r.ok).toBe(false);
      expect(r.message).toContain('Snap: respons tak terduga');
    });

    it('peringatan client key: placeholder/kosong/mode salah; tidak memengaruhi ok; kunci tidak bocor', async () => {
      const okc = core(200, { status_code: '404' });
      const r = await run(okc, core(400, {}), { clientKey: 'placeholder' });
      expect(r.ok).toBe(true);
      expect(r.message).toContain('Catatan: format Client key tidak lazim');
      expect(r.message).toContain('"SB-Mid-client-"');
      expect(r.message).not.toContain('placeholder');
      expect((await run(core(200, { status_code: '404' }), core(400, {}), { production: true, clientKey: 'SB-Mid-client-x' })).message).toContain('"Mid-client-"');
      expect((await run(core(200, { status_code: '404' }), core(400, {}))).message).not.toContain('Catatan:');
      expect((await run(core(200, { status_code: '404' }), core(400, {}), { production: true, clientKey: 'Mid-client-x' })).message).not.toContain('Catatan:');
    });
  });

  describe('createCheckout: galat Snap', () => {
    const co = () => m.createCheckout!({ invoiceId: 'x', amount: 1, description: 'd', dueAt: new Date(Date.now() + 3600_000) });
    it('403 {"error":"Access denied"} → ProviderError non-retryable, httpStatus & pesan Midtrans, tanpa kunci/Authorization', async () => {
      fetchMock.mockResolvedValueOnce(reply(403, { error: 'Access denied' }));
      const e = await co().catch((x) => x);
      expect(e).toBeInstanceOf(ProviderError);
      expect(e).toMatchObject({ retryable: false, httpStatus: 403 });
      expect(e.message).toContain('Access denied');
      expect(e.message).not.toContain(SK);
      expect(e.message.toLowerCase()).not.toContain('authorization');
    });
    it('401 memuat pesan; kunci yang dipantulkan disamarkan; pesan dipotong ≤300', async () => {
      fetchMock.mockResolvedValueOnce(reply(401, { error: `bad ${SK} ` + 'x'.repeat(500) }));
      const e = await co().catch((x) => x);
      expect(e).toMatchObject({ retryable: false, httpStatus: 401 });
      expect(e.message).not.toContain(SK);
      expect(e.message.length).toBeLessThan(500);
    });
    it('penyamaran: base64 Authorization, token kunci lain, dan body HTML WAF diringkas', async () => {
      const b64 = Buffer.from(`${SK}:`).toString('base64');
      fetchMock.mockResolvedValueOnce(reply(403, { error: `hdr Basic ${b64} k=SB-Mid-server-AbC_123 c=Mid-client-xyz` }));
      const e = await co().catch((x) => x);
      expect(e.message).not.toContain(b64);
      expect(e.message).not.toContain('AbC_123');
      expect(e.message).not.toContain('Mid-client-xyz');
      expect(e.message).toContain('***');
      fetchMock.mockResolvedValueOnce(new Response('<html><body>' + 'blocked '.repeat(100) + SK + '</body></html>', { status: 403 }));
      const w = await co().catch((x) => x);
      expect(w.message).toContain('(body non-JSON)');
      expect(w.message).not.toContain('<html>');
      expect(w.message).not.toContain(SK);
      expect(w.message.length).toBeLessThan(300);
    });
    it('400 → pesan error_messages + HTTP 400 non-retryable; 5xx & 429 → retryable', async () => {
      fetchMock.mockResolvedValueOnce(reply(400, { error_messages: ['a', 'b'] }));
      const e = await co().catch((x) => x);
      expect(e).toMatchObject({ retryable: false, httpStatus: 400 });
      expect(e.message).toContain('a; b');
      fetchMock.mockResolvedValueOnce(reply(502, {}));
      expect(await co().catch((x) => x)).toMatchObject({ retryable: true });
      fetchMock.mockResolvedValueOnce(reply(429, {}));
      expect(await co().catch((x) => x)).toMatchObject({ retryable: true });
    });
    it('200 → token & redirect (jalur sukses tetap)', async () => {
      fetchMock.mockResolvedValueOnce(reply(201, { token: 'tk', redirect_url: 'https://x/y' }));
      expect(await co()).toMatchObject({ token: 'tk', redirectUrl: 'https://x/y' });
    });
  });

  it('konfigurasi dasbor menentukan penyedia aktif & mode', async () => {
    setIntegrationLoader(async () => ({ kind: 'payment', provider: 'midtrans', config: { MIDTRANS_MODE: 'production' }, secrets: { MIDTRANS_SERVER_KEY: 'Mid-server-x' }, updated_at: '' }));
    invalidateIntegration();
    const s = await paymentSettings();
    expect(s).toMatchObject({ source: 'dashboard', provider: 'midtrans', midtrans: { serverKey: 'Mid-server-x', production: true } });
  });
});
