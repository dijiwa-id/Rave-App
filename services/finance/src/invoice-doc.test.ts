import { describe, expect, it } from 'vitest';
import { cleanText, INVOICE_HTML_MAX, sanitizeDoc, esc, invoiceFileName, invoiceHtml, invoiceNumber, methodLabel, rupiah, type InvoiceDoc } from './invoice-doc.js';
import { premiumDoc, proDoc } from './invoice-pdf.js';

const ORDER_ID = '0193a1b2-c3d4-7e5f-8a9b-0123456789ab';
const base = (over: Partial<InvoiceDoc> = {}): InvoiceDoc => ({
  product: 'PREMIUM',
  number: 'INV/PRM/202612/456789AB',
  status: 'PAID',
  kind: 'NEW',
  plan: 'INDIVIDUAL',
  cycle: 'MONTHLY',
  issuedAt: new Date('2026-12-01T03:00:00Z'),
  dueAt: new Date('2026-12-02T03:00:00Z'),
  paidAt: new Date('2026-12-01T04:30:00Z'),
  method: 'qris',
  provider: 'midtrans',
  periodStart: new Date('2026-12-01T04:30:00Z'),
  periodEnd: new Date('2027-01-01T04:30:00Z'),
  seller: { name: 'PT Contoh Dijiwa', npwp: '01.234.567.8-901.000', address: 'Jl. Contoh 1\nJakarta', email: 'bantuan@rave.id' },
  buyer: { name: 'Budi', email: 'budi@example.com', label: 'user' },
  lines: [
    { key: 'list_price', amount: 54_990 },
    { key: 'discount', amount: 0 },
  ],
  dpp: 49_541,
  ppnPct: 11,
  ppn: 5_449,
  total: 54_990,
  ppnIncluded: true,
  ...over,
});

describe('nomor & nama berkas invoice', () => {
  it('stabil: prefix produk, bulan WIB, 8 heks akhir ID pesanan', () => {
    expect(invoiceNumber('PREMIUM', ORDER_ID, new Date('2026-12-15T10:00:00Z'))).toBe('INV/PRM/202612/456789AB');
    expect(invoiceNumber('PRO', ORDER_ID, new Date('2026-12-15T10:00:00Z'))).toBe('INV/PRO/202612/456789AB');
    // 31 Des 20:00 UTC = 1 Jan 03:00 WIB → bulan Januari
    expect(invoiceNumber('PRO', ORDER_ID, new Date('2026-12-31T20:00:00Z'))).toBe('INV/PRO/202701/456789AB');
  });
  it('menolak ID bukan UUID', () => {
    expect(() => invoiceNumber('PRO', '../../etc', new Date())).toThrow();
  });
  it('nama berkas ASCII aman', () => {
    expect(invoiceFileName('INV/PRM/202612/456789AB')).toBe('INV-PRM-202612-456789AB.pdf');
  });
});

describe('templat invoice', () => {
  it('escape teks pengguna & pengaturan (tanpa tag/atribut yang lolos)', () => {
    const html = invoiceHtml(base({ buyer: { name: '<img src=x onerror=alert(1)>', email: '"a"@x', label: 'user' }, seller: { name: '<script>x</script>', npwp: '', address: '', email: '' } }), 'id');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;a&quot;@x');
    expect(esc(`<'&">`)).toBe('&lt;&#39;&amp;&quot;&gt;');
  });
  it('tanpa sumber eksternal; CSP default-src none', () => {
    const html = invoiceHtml(base(), 'en');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/(src|href)="https?:/);
  });
  it('rupiah format id-ID di kedua bahasa, PPN & DPP tercetak', () => {
    for (const l of ['id', 'en'] as const) {
      const html = invoiceHtml(base(), l);
      expect(html).toContain('Rp 54.990');
      expect(html).toContain('Rp 49.541');
      expect(html).toContain('Rp 5.449');
    }
    expect(invoiceHtml(base(), 'id')).toContain('PPN 11%');
    expect(invoiceHtml(base(), 'en')).toContain('VAT 11%');
    expect(rupiah(-1500)).toBe('−Rp 1.500');
  });
  it('status: LUNAS + tanggal & metode bayar; selain lunas ditandai jelas', () => {
    const paid = invoiceHtml(base(), 'id');
    expect(paid).toContain('LUNAS');
    expect(paid).toContain('QRIS');
    expect(paid).toContain('Tanggal bayar');
    const pending = invoiceHtml(base({ status: 'PENDING', paidAt: null }), 'id');
    expect(pending).toContain('BELUM DIBAYAR');
    expect(pending).toContain('Jatuh tempo');
    expect(pending).not.toContain('Tanggal bayar');
    expect(invoiceHtml(base({ status: 'EXPIRED' }), 'id')).toContain('KEDALUWARSA');
    expect(invoiceHtml(base({ status: 'VOID' }), 'id')).toContain('BATAL');
    expect(invoiceHtml(base({ status: 'VOID' }), 'en')).toContain('CANCELLED');
    expect(invoiceHtml(base({ status: 'PENDING' }), 'en')).toContain('UNPAID');
  });
  it('badan hukum belum diatur → penanda, bukan kosong', () => {
    expect(invoiceHtml(base({ seller: { name: '', npwp: '', address: '', email: '' } }), 'id')).toContain('[Nama badan hukum belum diatur]');
  });
  it('label metode', () => {
    expect(methodLabel({ kind: 'NEW', method: 'bank_transfer', provider: 'midtrans' }, 'en')).toBe('Bank transfer (Virtual Account)');
    expect(methodLabel({ kind: 'NEW', method: null, provider: 'sandbox' }, 'id')).toBe('Simulasi (sandbox)');
    expect(methodLabel({ kind: 'COMPLIMENTARY', method: null, provider: null }, 'id')).toBe('Komplimen (tanpa biaya)');
    expect(methodLabel({ kind: 'NEW', method: '<b>x</b>', provider: 'midtrans' }, 'id')).toBe('bxb');
  });
});

describe('pemetaan pesanan → dokumen', () => {
  it('Premium: harga termasuk PPN, potongan = harga daftar − total', () => {
    const doc = premiumDoc(
      { id: ORDER_ID, status: 'PAID', kind: 'RENEWAL', plan: 'DUO', cycle: 'YEARLY', created_at: '2026-12-01T00:00:00Z', list_price: 600_000, total: 540_000, dpp: 486_486, ppn: 53_514, ppn_pct: 11, paid_at: '2026-12-01T01:00:00Z', method: 'gopay', inv_provider: 'midtrans' },
      { name: 'Ani' },
    );
    expect(doc.lines).toEqual([
      { key: 'list_price', amount: 600_000 },
      { key: 'discount', amount: -60_000 },
    ]);
    expect(doc.dpp + doc.ppn).toBe(doc.total);
    expect(doc.ppnIncluded).toBe(true);
    expect(doc.buyer).toEqual({ name: 'Ani', email: null, label: 'user' }); // email pembeli tidak dicetak
    const html = invoiceHtml(doc, 'id');
    expect(html).not.toMatch(/ani@|@example/);
    expect(html).toContain('Perpanjangan RAVE Premium Duo (tahunan)');
    expect(html).toContain('−Rp 60.000');
  });
  it('Pro: PPN ditambahkan, DPP = subtotal − kredit prorata', () => {
    const doc = proDoc(
      { id: ORDER_ID, status: 'PENDING', kind: 'UPGRADE', plan: 'LABEL', cycle: 'MONTHLY', created_at: '2026-12-01T00:00:00Z', subtotal: 1_000_000, credit: 250_000, ppn: 82_500, ppn_pct: 11, total: 832_500, inv_due_at: '2026-12-02T00:00:00Z' },
      { name: 'Label Nusantara' },
    );
    expect(doc.dpp).toBe(750_000);
    expect(doc.dpp + doc.ppn).toBe(doc.total);
    expect(doc.ppnIncluded).toBe(false);
    const html = invoiceHtml(doc, 'en');
    expect(html).toContain('Upgrade RAVE Pro Label (monthly)');
    expect(html).toContain('Prorated credit');
    expect(html).toContain('Organization');
  });
  it('Pro komplimen: total 0, tanpa siklus, tanpa catatan internal', () => {
    const doc = proDoc(
      { id: ORDER_ID, status: 'PAID', kind: 'COMPLIMENTARY', plan: 'PRO', cycle: 'MONTHLY', created_at: '2026-12-01T00:00:00Z', subtotal: 0, credit: 0, ppn: 0, ppn_pct: 0, total: 0, paid_at: '2026-12-01T00:00:00Z', note: 'Komplimen 3 bln: alasan internal' },
      { name: 'Org' },
    );
    const html = invoiceHtml(doc, 'id');
    expect(html).toContain('Komplimen RAVE Pro</b>');
    expect(html).not.toContain('alasan internal');
  });
});

describe('ketahanan templat (#116 tahap 2)', () => {
  it('cleanText: buang kontrol, bidi override, lebar-nol; ratakan spasi; potong per titik kode', () => {
    expect(cleanText('Bu\u202Edi\u0000 \u200BS\n\t  antoso', 50)).toBe('Budi S antoso');
    expect(cleanText('a\u2066b\u2069c\uFEFF', 10)).toBe('abc');
    expect(cleanText('in\u00ADvoice', 20)).toBe('invoice'); // soft hyphen
    expect(cleanText('x'.repeat(500), 200)).toHaveLength(200);
    expect(cleanText('😀'.repeat(300), 200)).toBe('😀'.repeat(200)); // tidak memotong pasangan surrogate
    expect(cleanText('Jl. A\r\n\r\n\r\n\r\nJakarta', 100, true)).toBe('Jl. A\n\nJakarta');
    expect(cleanText(null, 10)).toBe('');
  });
  it('sanitizeDoc membersihkan pembeli, penjual, metode; angka & nomor tidak berubah', () => {
    const d = sanitizeDoc(base({ buyer: { name: 'A\u202EB', email: 'x@y.id\n', label: 'user' }, seller: { name: 'PT\u0007X', npwp: '1', address: 'a\n\n\n\nb', email: 'e@x.id' }, method: 'qr\u0000is' }));
    expect([d.buyer.name, d.buyer.email, d.seller.name, d.seller.address, d.method]).toEqual(['AB', 'x@y.id', 'PTX', 'a\n\nb', 'qris']);
    expect([d.number, d.total, d.dpp, d.ppn]).toEqual(['INV/PRM/202612/456789AB', 54_990, 49_541, 5_449]);
  });
  it('HTML tidak memuat bidi override dari nama pengguna; nama sangat panjang dipotong', () => {
    const html = invoiceHtml(base({ buyer: { name: 'Budi\u202E' + 'z'.repeat(5_000), email: null, label: 'user' } }), 'id');
    expect(html).not.toMatch(/\u202E/);
    expect(html.length).toBeLessThan(INVOICE_HTML_MAX);
  });
  it('alamat penjual ekstrem tetap di bawah batas ukuran HTML', () => {
    const html = invoiceHtml(base({ seller: { name: 'n'.repeat(10_000), npwp: 'z'.repeat(10_000), address: 'a\n'.repeat(50_000), email: 'e'.repeat(10_000) } }), 'en');
    expect(html.length).toBeLessThan(INVOICE_HTML_MAX);
  });
});
