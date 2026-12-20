// Dokumen invoice langganan (RAVE Premium & RAVE Pro) — model + templat HTML murni (tanpa I/O) untuk dirender ke PDF.
// Semua teks berasal dari data pesanan/pengaturan dan SELALU di-escape; templat tidak memuat sumber eksternal apa pun.
import { PLAN_LABEL, PREMIUM_PLAN_LABEL, type BillingCycle, type PremiumPlan, type ProPlan } from '@rave/domain';

export type InvoiceLocale = 'id' | 'en';
export type InvoiceStatus = 'PAID' | 'PENDING' | 'EXPIRED' | 'VOID';
export type InvoiceProduct = 'PREMIUM' | 'PRO';

export interface InvoiceLine {
  key: 'list_price' | 'discount' | 'subtotal' | 'credit';
  /** Nilai Rupiah; potongan (diskon/kredit) ditulis negatif. */
  amount: number;
}

export interface InvoiceDoc {
  product: InvoiceProduct;
  number: string;
  status: InvoiceStatus;
  kind: 'NEW' | 'RENEWAL' | 'UPGRADE' | 'COMPLIMENTARY';
  plan: string;
  cycle: BillingCycle;
  issuedAt: Date;
  dueAt: Date | null;
  paidAt: Date | null;
  /** Kode metode bayar dari penyedia (mis. `qris`, `bank_transfer`) atau null. */
  method: string | null;
  provider: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  seller: { name: string; npwp: string; address: string; email: string };
  buyer: { name: string; email: string | null; label: 'user' | 'org' };
  lines: InvoiceLine[];
  /** Dasar Pengenaan Pajak. */
  dpp: number;
  ppnPct: number;
  ppn: number;
  total: number;
  /** Harga Premium sudah termasuk PPN; RAVE Pro belum (PPN ditambahkan). */
  ppnIncluded: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Nomor invoice stabil dari pesanan (tanpa tabel penomoran): INV/<PRM|PRO>/<YYYYMM WIB>/<8 heks akhir ID pesanan>.
 * 8 heks akhir UUIDv7 = bagian acak (bukan stempel waktu), jadi tidak bertabrakan antar pesanan di bulan yang sama.
 */
export function invoiceNumber(product: InvoiceProduct, orderId: string, createdAt: Date): string {
  if (!UUID.test(orderId)) throw new Error('ID pesanan tidak valid');
  const ym = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).format(createdAt).replace('-', '');
  return `INV/${product === 'PREMIUM' ? 'PRM' : 'PRO'}/${ym}/${orderId.replace(/-/g, '').slice(-8).toUpperCase()}`;
}

/** Nama berkas unduhan (ASCII aman untuk Content-Disposition). */
export function invoiceFileName(number: string): string {
  return `${number.replace(/[^A-Za-z0-9]+/g, '-')}.pdf`;
}

/**
 * Teks dari luar (nama pengguna/organisasi, pengaturan Legalitas) → aman dicetak: buang karakter kontrol, pemformat dua arah
 * (U+202A–202E, U+2066–2069 dapat membalik tampilan nama/angka) & lebar-nol, ratakan spasi, potong ke `max`.
 * `multiline` mempertahankan baris baru (alamat). Escape HTML tetap dilakukan `esc` saat dirender.
 */
export function cleanText(s: unknown, max: number, multiline = false): string {
  let t = String(s ?? '').normalize('NFC');
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '');
  t = multiline ? t.replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ').replace(/\n{3,}/g, '\n\n') : t.replace(/\s+/g, ' ');
  return Array.from(t.trim()).slice(0, max).join('');
}

/** Salinan dokumen dengan semua teks bebas dibersihkan & dibatasi panjangnya (angka/enum tidak disentuh). */
export function sanitizeDoc(doc: InvoiceDoc): InvoiceDoc {
  return {
    ...doc,
    method: doc.method === null ? null : cleanText(doc.method, 40),
    provider: doc.provider === null ? null : cleanText(doc.provider, 40),
    seller: { name: cleanText(doc.seller.name, 200), npwp: cleanText(doc.seller.npwp, 40), address: cleanText(doc.seller.address, 500, true), email: cleanText(doc.seller.email, 200) },
    buyer: { ...doc.buyer, name: cleanText(doc.buyer.name, 200), email: doc.buyer.email === null ? null : cleanText(doc.buyer.email, 200) },
  };
}

/** Batas keras ukuran HTML invoice (invoice normal ≈ 10 KB); melebihi ini = data tak wajar, bukan dokumen. */
export const INVOICE_HTML_MAX = 120_000;

export const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Rupiah selalu format id-ID (titik ribuan), apa pun bahasa dokumen. */
export const rupiah = (n: number) => `${n < 0 ? '−' : ''}Rp ${Math.abs(Math.round(n)).toLocaleString('id-ID')}`;

const fmtDate = (d: Date | null, l: InvoiceLocale, time = false) =>
  d
    ? new Intl.DateTimeFormat(l === 'en' ? 'en-GB' : 'id-ID', {
        timeZone: 'Asia/Jakarta',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        ...(time ? { hour: '2-digit', minute: '2-digit' } : {}),
      }).format(d) + (time ? ' WIB' : '')
    : '—';

const METHOD: Record<string, [string, string]> = {
  qris: ['QRIS', 'QRIS'],
  gopay: ['GoPay', 'GoPay'],
  shopeepay: ['ShopeePay', 'ShopeePay'],
  credit_card: ['Kartu kredit/debit', 'Credit/debit card'],
  bank_transfer: ['Transfer bank (Virtual Account)', 'Bank transfer (Virtual Account)'],
  echannel: ['Mandiri Bill Payment', 'Mandiri Bill Payment'],
  permata_va: ['Virtual Account Permata', 'Permata Virtual Account'],
  cstore: ['Gerai retail', 'Retail outlet'],
  akulaku: ['Akulaku', 'Akulaku'],
  kredivo: ['Kredivo', 'Kredivo'],
};

const T = {
  id: {
    title: 'INVOICE',
    number: 'Nomor',
    issued: 'Tanggal terbit',
    due: 'Jatuh tempo',
    paidAt: 'Tanggal bayar',
    method: 'Metode bayar',
    seller: 'Diterbitkan oleh',
    buyer: 'Ditagihkan kepada',
    org: 'Organisasi',
    npwp: 'NPWP',
    item: 'Deskripsi',
    period: 'Periode layanan',
    amount: 'Jumlah',
    dpp: 'Dasar Pengenaan Pajak (DPP)',
    ppn: (p: number) => `PPN ${fmtPct(p, 'id')}`,
    total: 'Total',
    ppnIncluded: 'Harga sudah termasuk PPN.',
    ppnExcluded: 'Harga belum termasuk PPN; PPN ditambahkan pada total.',
    status: { PAID: 'LUNAS', PENDING: 'BELUM DIBAYAR', EXPIRED: 'KEDALUWARSA', VOID: 'BATAL' } as Record<InvoiceStatus, string>,
    statusNote: {
      PAID: '',
      PENDING: 'Tagihan ini belum dibayar. Bayar dari halaman langganan sebelum jatuh tempo.',
      EXPIRED: 'Tagihan ini kedaluwarsa dan tidak dapat dibayar lagi.',
      VOID: 'Tagihan ini dibatalkan dan tidak berlaku.',
    } as Record<InvoiceStatus, string>,
    lines: { list_price: 'Harga paket', discount: 'Potongan', subtotal: 'Harga paket', credit: 'Kredit prorata sisa periode' },
    kind: { NEW: 'Langganan', RENEWAL: 'Perpanjangan', UPGRADE: 'Upgrade', COMPLIMENTARY: 'Komplimen' },
    cycle: { MONTHLY: 'bulanan', YEARLY: 'tahunan' },
    complimentary: 'Komplimen (tanpa biaya)',
    sandbox: 'Simulasi (sandbox)',
    taxNote: 'Dokumen ini bukan Faktur Pajak. Faktur Pajak untuk pembeli ber-NPWP dapat diminta melalui tim RAVE.',
    electronic: 'Dokumen elektronik — sah tanpa tanda tangan basah.',
    contact: (e: string) => `Pertanyaan tagihan: ${e}`,
    unset: '[Nama badan hukum belum diatur]',
  },
  en: {
    title: 'INVOICE',
    number: 'Number',
    issued: 'Issue date',
    due: 'Due date',
    paidAt: 'Payment date',
    method: 'Payment method',
    seller: 'Issued by',
    buyer: 'Billed to',
    org: 'Organization',
    npwp: 'Tax ID (NPWP)',
    item: 'Description',
    period: 'Service period',
    amount: 'Amount',
    dpp: 'Tax base (DPP)',
    ppn: (p: number) => `VAT ${fmtPct(p, 'en')}`,
    total: 'Total',
    ppnIncluded: 'Prices include VAT.',
    ppnExcluded: 'Prices exclude VAT; VAT is added to the total.',
    status: { PAID: 'PAID', PENDING: 'UNPAID', EXPIRED: 'EXPIRED', VOID: 'CANCELLED' } as Record<InvoiceStatus, string>,
    statusNote: {
      PAID: '',
      PENDING: 'This invoice has not been paid. Pay it from your subscription page before the due date.',
      EXPIRED: 'This invoice has expired and can no longer be paid.',
      VOID: 'This invoice was cancelled and is no longer valid.',
    } as Record<InvoiceStatus, string>,
    lines: { list_price: 'Plan price', discount: 'Discount', subtotal: 'Plan price', credit: 'Prorated credit for the remaining period' },
    kind: { NEW: 'Subscription', RENEWAL: 'Renewal', UPGRADE: 'Upgrade', COMPLIMENTARY: 'Complimentary' },
    cycle: { MONTHLY: 'monthly', YEARLY: 'yearly' },
    complimentary: 'Complimentary (no charge)',
    sandbox: 'Simulation (sandbox)',
    taxNote: 'This document is not a tax invoice (Faktur Pajak). Tax invoices for buyers with an NPWP are available from the RAVE team.',
    electronic: 'Electronic document — valid without a wet signature.',
    contact: (e: string) => `Billing questions: ${e}`,
    unset: '[Legal entity name not set]',
  },
};

function fmtPct(p: number, l: InvoiceLocale) {
  return `${Number(p).toLocaleString(l === 'en' ? 'en-GB' : 'id-ID', { maximumFractionDigits: 2 })}%`;
}

export function methodLabel(doc: Pick<InvoiceDoc, 'kind' | 'method' | 'provider'>, l: InvoiceLocale): string {
  const t = T[l];
  if (doc.kind === 'COMPLIMENTARY') return t.complimentary;
  const m = (doc.method ?? '').toLowerCase();
  if (METHOD[m]) return METHOD[m][l === 'en' ? 1 : 0];
  if (!m || m === 'midtrans') return doc.provider === 'sandbox' || !doc.provider ? t.sandbox : 'Midtrans';
  return m.replace(/[^a-z0-9_ -]/gi, '').replace(/_/g, ' ');
}

export function itemLabel(doc: Pick<InvoiceDoc, 'product' | 'kind' | 'plan' | 'cycle'>, l: InvoiceLocale): string {
  const t = T[l];
  const product =
    doc.product === 'PREMIUM'
      ? `RAVE Premium ${PREMIUM_PLAN_LABEL[doc.plan as PremiumPlan] ?? doc.plan}`
      : doc.plan === 'PRO'
        ? 'RAVE Pro'
        : `RAVE Pro ${PLAN_LABEL[doc.plan as ProPlan] ?? doc.plan}`;
  const cycle = doc.kind === 'COMPLIMENTARY' ? '' : ` (${t.cycle[doc.cycle]})`;
  return `${t.kind[doc.kind]} ${product}${cycle}`;
}

/** HTML invoice A4 (CSS cetak inline, tanpa JS/gambar eksternal). */
export function invoiceHtml(raw: InvoiceDoc, l: InvoiceLocale): string {
  const doc = sanitizeDoc(raw);
  const t = T[l];
  const st = doc.status;
  const tone = st === 'PAID' ? '#0a7a3d' : st === 'PENDING' ? '#b45309' : '#9b1c1c';
  const period = doc.periodStart && doc.periodEnd ? `${fmtDate(doc.periodStart, l)} – ${fmtDate(doc.periodEnd, l)}` : '—';
  const meta: [string, string][] = [
    [t.number, doc.number],
    [t.issued, fmtDate(doc.issuedAt, l)],
  ];
  if (st === 'PAID') meta.push([t.paidAt, fmtDate(doc.paidAt, l, true)], [t.method, methodLabel(doc, l)]);
  else if (doc.dueAt) meta.push([t.due, fmtDate(doc.dueAt, l, true)]);
  const lines = doc.lines
    .filter((x) => x.amount !== 0 || x.key === 'list_price' || x.key === 'subtotal')
    .map((x) => `<tr><td>${esc(t.lines[x.key])}</td><td class="r">${esc(rupiah(x.amount))}</td></tr>`)
    .join('');
  const sellerRows = [
    `<b>${esc(doc.seller.name || t.unset)}</b>`,
    doc.seller.npwp ? `${esc(t.npwp)}: <span class="nw">${esc(doc.seller.npwp)}</span>` : '',
    doc.seller.address ? esc(doc.seller.address).replace(/\r?\n/g, '<br>') : '',
    doc.seller.email ? esc(doc.seller.email) : '',
  ].filter(Boolean);
  const buyerRows = [
    doc.buyer.label === 'org' ? `<span class="muted">${esc(t.org)}</span>` : '',
    `<b>${esc(doc.buyer.name)}</b>`,
    doc.buyer.email ? esc(doc.buyer.email) : '',
  ].filter(Boolean);

  const html = `<!doctype html><html lang="${l}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(doc.number)}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:'Liberation Sans','DejaVu Sans',Arial,sans-serif;font-size:10pt;color:#111;line-height:1.45}
  .top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #111;padding-bottom:10px}
  .brand{font-size:20pt;font-weight:700;letter-spacing:.14em}
  .title{text-align:right}
  .title h1{margin:0;font-size:16pt;letter-spacing:.12em}
  .stamp{display:inline-block;margin-top:6px;padding:3px 10px;border:2px solid ${tone};color:${tone};font-weight:700;letter-spacing:.08em;font-size:10pt}
  .note{margin:10px 0 0;padding:6px 10px;border-left:3px solid ${tone};background:#f7f7f5;font-size:9pt}
  .parties{display:flex;gap:24px;margin:16px 0}
  .parties>div{flex:1;min-width:0}
  .parties>div:last-child{flex:1.8}
  .nw{white-space:nowrap}
  h2{font-size:8pt;text-transform:uppercase;letter-spacing:.1em;color:#555;margin:0 0 4px}
  .muted{color:#555;font-size:8.5pt}
  table{width:100%;border-collapse:collapse}
  .meta{font-size:9pt}
  .meta td{padding:2px 0;vertical-align:top;overflow-wrap:anywhere}
  .meta td:first-child{color:#555;width:1%;white-space:nowrap;padding-right:10px}
  .items{margin-top:14px}
  .items th{text-align:left;font-size:8pt;text-transform:uppercase;letter-spacing:.08em;color:#555;border-bottom:1px solid #999;padding:6px 0}
  .items td{padding:6px 0;border-bottom:1px solid #e3e3e3;vertical-align:top}
  .r{text-align:right;white-space:nowrap}
  .items th.r{text-align:right}
  .sum{width:60%;margin-left:auto;margin-top:8px}
  .sum td{padding:3px 0}
  .sum tr.total td{border-top:2px solid #111;font-weight:700;font-size:12pt;padding-top:6px}
  footer{margin-top:24px;padding-top:8px;border-top:1px solid #ccc;font-size:8pt;color:#555}
  footer p{margin:2px 0}
</style></head><body>
<div class="top">
  <div><div class="brand">RAVE</div><div class="muted">${esc(doc.seller.name || t.unset)}</div></div>
  <div class="title"><h1>${esc(t.title)}</h1><div class="stamp">${esc(t.status[st])}</div></div>
</div>
${t.statusNote[st] ? `<p class="note">${esc(t.statusNote[st])}</p>` : ''}
<div class="parties">
  <div><h2>${esc(t.seller)}</h2>${sellerRows.join('<br>')}</div>
  <div><h2>${esc(t.buyer)}</h2>${buyerRows.join('<br>')}</div>
  <div><table class="meta">${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table></div>
</div>
<table class="items">
  <thead><tr><th>${esc(t.item)}</th><th>${esc(t.period)}</th><th class="r">${esc(t.amount)}</th></tr></thead>
  <tbody><tr><td><b>${esc(itemLabel(doc, l))}</b></td><td>${esc(period)}</td><td class="r">${esc(rupiah(doc.total))}</td></tr></tbody>
</table>
<table class="sum">
  ${lines}
  <tr><td>${esc(t.dpp)}</td><td class="r">${esc(rupiah(doc.dpp))}</td></tr>
  <tr><td>${esc(t.ppn(doc.ppnPct))}</td><td class="r">${esc(rupiah(doc.ppn))}</td></tr>
  <tr class="total"><td>${esc(t.total)}</td><td class="r">${esc(rupiah(doc.total))}</td></tr>
</table>
<footer>
  <p>${esc(doc.ppnIncluded ? t.ppnIncluded : t.ppnExcluded)} ${esc(t.taxNote)}</p>
  <p>${esc(t.electronic)}${doc.seller.email ? ' ' + esc(t.contact(doc.seller.email)) : ''}</p>
</footer>
</body></html>`;
  if (html.length > INVOICE_HTML_MAX) throw new Error('invoice terlalu besar');
  return html;
}

/** Footer Puppeteer: nomor invoice + halaman (template berjalan tanpa CSS dokumen → gaya inline). */
export function invoiceFooterTemplate(doc: InvoiceDoc, l: InvoiceLocale): string {
  const page = l === 'en' ? ['Page', 'of'] : ['Halaman', 'dari'];
  return `<div style="width:100%;font-family:'Liberation Sans',Arial,sans-serif;font-size:7.5px;color:#555;padding:0 16mm;display:flex;justify-content:space-between"><span>${esc(doc.number)}</span><span>${page[0]} <span class="pageNumber"></span> ${page[1]} <span class="totalPages"></span></span></div>`;
}
