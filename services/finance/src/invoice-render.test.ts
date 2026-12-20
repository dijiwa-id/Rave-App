// #116 tahap 2: ketahanan klien render PDF — galat generik (tanpa bocor isi/URL), batas waktu, batas ukuran, bukti PDF.
import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '@rave/service-kit';
import { INVOICE_PDF_MAX_BYTES, renderViaBooking } from './invoice-pdf.js';
import type { InvoiceDoc } from './invoice-doc.js';

const doc = {
  product: 'PRO', number: 'INV/PRO/202612/456789AB', status: 'PAID', kind: 'NEW', plan: 'PRO', cycle: 'MONTHLY', issuedAt: new Date('2026-12-01T03:00:00Z'), dueAt: null, paidAt: new Date('2026-12-01T04:00:00Z'),
  method: 'qris', provider: 'midtrans', periodStart: null, periodEnd: null, seller: { name: 'PT X', npwp: '', address: '', email: '' }, buyer: { name: 'Org', email: null, label: 'org' },
  lines: [{ key: 'subtotal', amount: 500_000 }], dpp: 500_000, ppnPct: 11, ppn: 55_000, total: 555_000, ppnIncluded: false,
} as InvoiceDoc;
const pdf = (n = 2000) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(n)]);
const resp = (body: BodyInit, type = 'application/pdf', status = 200) => new Response(body, { status, headers: { 'content-type': type } });
const run = (f: () => Response | Promise<Response>) => renderViaBooking(doc, 'id', (async () => f()) as unknown as typeof fetch);

describe('renderViaBooking (hardening)', () => {
  it('sukses: kembalikan PDF', async () => {
    expect((await run(() => resp(pdf()))).subarray(0, 5).toString()).toBe('%PDF-');
  });
  it('galat renderer: 502 generik, isi respons internal tidak bocor', async () => {
    const e = await run(() => resp('Error: /srv/chromium crashed at /home/app/secret.js:12', 'text/plain', 500)).catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(502);
    expect(String(e.detail) + String(e.message)).not.toMatch(/chromium|secret|\/srv|\/home/i);
  });
  it('respons 200 tetapi bukan PDF → 502', async () => {
    const e = await run(() => resp(Buffer.from('<html>oops</html>'), 'application/pdf')).catch((x) => x);
    expect(e.status).toBe(502);
  });
  it('terlalu besar (header & isi aktual) → 502', async () => {
    const big = pdf(INVOICE_PDF_MAX_BYTES + 10);
    expect((await run(() => resp(big)).catch((x) => x)).status).toBe(502);
    const r = new Response(pdf(), { status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(INVOICE_PDF_MAX_BYTES + 1) } });
    expect((await run(() => r).catch((x) => x)).status).toBe(502);
  });
  it('timeout → 504, jaringan putus → 502, keduanya generik', async () => {
    const t = Object.assign(new Error('The operation was aborted due to timeout (http://booking:4004/x)'), { name: 'TimeoutError' });
    const e1 = await run(() => Promise.reject(t) as never).catch((x) => x);
    expect(e1.status).toBe(504);
    expect(String(e1.detail)).not.toMatch(/booking|4004|http/);
    const e2 = await run(() => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:4004')) as never).catch((x) => x);
    expect(e2.status).toBe(502);
    expect(String(e2.detail)).not.toMatch(/ECONNREFUSED|10\.0/);
  });
  it('dokumen melebihi batas HTML → 502 tanpa memanggil renderer', async () => {
    const f = vi.fn();
    const huge = { ...doc, lines: Array.from({ length: 6000 }, () => ({ key: 'credit', amount: -1 })) } as unknown as InvoiceDoc;
    const e = await renderViaBooking(huge, 'id', f as unknown as typeof fetch).catch((x) => x);
    expect(e.status).toBe(502);
    expect(f).not.toHaveBeenCalled();
  });
});
