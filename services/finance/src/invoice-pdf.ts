// Unduhan invoice PDF dari riwayat tagihan RAVE Premium (pengguna) & RAVE Pro (organisasi).
// Otorisasi: Premium → hanya pemilik pesanan; Pro → anggota org ber-peran OWNER/ADMIN/FINANCE; back office → izin
// finance.view / billing.manage. Pesanan yang tidak ada ATAU bukan milik peminta → 404 yang sama (tidak membocorkan ID).
// Render lewat booking (/internal/pdf/render) — satu-satunya service ber-Chromium (lihat services/booking/src/routes-render.ts).
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  HttpError,
  callService,
  notFound,
  orgMembership,
  reqLocale,
  requireAuth,
  requirePermission,
  serviceHeaders,
  serviceUrl,
  settings,
  type AuthUser,
  type Db,
  type OrgRole,
  type ServiceContext,
  audit,
} from '@rave/service-kit';
import { invoiceFileName, invoiceFooterTemplate, invoiceHtml, invoiceNumber, type InvoiceDoc, type InvoiceLocale } from './invoice-doc.js';
import { getOrPersistInvoicePdf, type BlobStore } from './invoice-store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Peran org yang boleh mengunduh invoice RAVE Pro (sama dengan yang mengelola keuangan org). */
export const PRO_INVOICE_ROLES: OrgRole[] = ['OWNER', 'ADMIN', 'FINANCE'];

const ORDER_SQL = (table: 'premium_orders' | 'pro_orders') =>
  `SELECT o.*, i.due_at AS inv_due_at, i.paid_at AS inv_paid_at, i.provider AS inv_provider,
          (SELECT w.payload->>'method' FROM pg_webhook_events w WHERE w.invoice_id = o.invoice_id AND w.status = 'PAID' ORDER BY w.received_at LIMIT 1) AS method
     FROM ${table} o LEFT JOIN invoices i ON i.id = o.invoice_id WHERE o.id = $1`;

/** Pesanan Premium milik `userId` (null = tanpa batasan pemilik, khusus back office). Bukan milik → null. */
export async function loadPremiumOrder(db: Db, orderId: string, userId: string | null) {
  if (!UUID.test(orderId)) return null;
  const o = await db.one(ORDER_SQL('premium_orders'), [orderId]);
  if (!o || (userId !== null && o.user_id !== userId)) return null;
  return o;
}

/** Pesanan Pro milik org `orgId` yang boleh dilihat `user` (null user = back office). Bukan milik / peran kurang → null. */
export async function loadProOrder(db: Db, orderId: string, access: { orgId: string; user: AuthUser } | null) {
  if (!UUID.test(orderId)) return null;
  if (access && (!UUID.test(access.orgId) || !orgMembership(access.user, access.orgId, PRO_INVOICE_ROLES))) return null;
  const o = await db.one(ORDER_SQL('pro_orders'), [orderId]);
  if (!o || (access && o.org_id !== access.orgId)) return null;
  return o;
}

const str = (k: string) => {
  try {
    return String(settings.get(k) ?? '').trim();
  } catch {
    return '';
  }
};
const seller = () => ({ name: str('legal.entity_name'), npwp: str('legal.npwp'), address: str('legal.address'), email: str('general.support_email') });
const d = (v: unknown) => (v ? new Date(v as string) : null);

/** Email pembeli sengaja TIDAK dicetak di PDF (keputusan pemilik 12-21): cukup nama + nomor pesanan. */
export function premiumDoc(o: any, buyer: { name: string }): InvoiceDoc {
  const list = Number(o.list_price);
  const total = Number(o.total);
  return {
    product: 'PREMIUM',
    number: invoiceNumber('PREMIUM', o.id, new Date(o.created_at)),
    status: o.status,
    kind: o.kind,
    plan: o.plan,
    cycle: o.cycle,
    issuedAt: new Date(o.created_at),
    dueAt: d(o.inv_due_at),
    paidAt: d(o.paid_at ?? o.inv_paid_at),
    method: o.method ?? null,
    provider: o.inv_provider ?? null,
    periodStart: d(o.period_start),
    periodEnd: d(o.period_end),
    seller: seller(),
    buyer: { name: buyer.name, email: null, label: 'user' },
    lines: [
      { key: 'list_price', amount: list },
      { key: 'discount', amount: -Math.max(0, list - total) },
    ],
    dpp: Number(o.dpp),
    ppnPct: Number(o.ppn_pct),
    ppn: Number(o.ppn),
    total,
    ppnIncluded: true,
  };
}

export function proDoc(o: any, buyer: { name: string }): InvoiceDoc {
  const subtotal = Number(o.subtotal);
  const credit = Number(o.credit);
  const ppn = Number(o.ppn);
  return {
    product: 'PRO',
    number: invoiceNumber('PRO', o.id, new Date(o.created_at)),
    status: o.status,
    kind: o.kind,
    plan: o.plan,
    cycle: o.cycle,
    issuedAt: new Date(o.created_at),
    dueAt: d(o.inv_due_at),
    paidAt: d(o.paid_at ?? o.inv_paid_at),
    method: o.method ?? null,
    provider: o.inv_provider ?? null,
    periodStart: d(o.period_start),
    periodEnd: d(o.period_end),
    seller: seller(),
    buyer: { name: buyer.name, email: null, label: 'org' },
    lines: [
      { key: 'subtotal', amount: subtotal },
      { key: 'credit', amount: -credit },
    ],
    dpp: Math.max(0, subtotal - credit),
    ppnPct: Number(o.ppn_pct),
    ppn,
    total: Number(o.total),
    ppnIncluded: false,
  };
}

const BUYER_PENDING = () => new HttpError(503, 'Service Unavailable', 'Data pembeli belum tersedia, coba lagi sebentar');

/**
 * `strict` (dipakai saat PDF akan DISIMPAN permanen): nama pembeli dibekukan di dokumen, jadi data IAM kosong/gagal dianggap gagal
 * sementara (503 → job mencoba lagi) — jangan pernah membekukan nama pengganti "—". Tanpa strict (invoice belum lunas, hanya dirender sesaat) → "—".
 */
export async function premiumBuyer(userId: string, strict = false) {
  type Brief = { data: { id: string; display_name: string; email: string | null }[] };
  const r = await callService<Brief>('finance', 'iam', '/internal/premium/users/brief', { method: 'POST', body: { ids: [userId] } }).catch((): Brief => {
    if (strict) throw BUYER_PENDING();
    return { data: [] };
  });
  const b = r.data?.find((x) => x.id === userId);
  if (strict && !b?.display_name?.trim()) throw BUYER_PENDING();
  return { name: b?.display_name || '—', email: b?.email ?? null };
}

export async function proBuyer(db: Db, orgId: string, strict = false) {
  const o = await callService<{ name?: string }>('finance', 'iam', `/internal/orgs/${orgId}`).catch(() => null);
  if (o?.name?.trim()) return { name: o.name };
  const s = await db.one(`SELECT org_name FROM pro_subscriptions WHERE org_id=$1`, [orgId]);
  if (strict && !s?.org_name?.trim()) throw BUYER_PENDING();
  return { name: s?.org_name || '—' };
}

/** Batas keras PDF hasil render (invoice satu halaman ≈ 50–150 KB). */
export const INVOICE_PDF_MAX_BYTES = 4 * 1024 * 1024;
/** Batas waktu total ke renderer; booking sendiri membatasi 30 dtk muat + 30 dtk cetak, antrean slot dihitung di sini. */
export const RENDER_TIMEOUT_MS = 45_000;

/**
 * HTML → PDF lewat renderer booking. Batas waktu lebih longgar dari callService (Chromium dingin bisa 2–5 dtk).
 * Galat ke pemanggil SELALU generik (tanpa isi respons/pesan internal renderer/URL service); rinciannya hanya di log renderer.
 */
export async function renderViaBooking(doc: InvoiceDoc, l: InvoiceLocale, fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const fail = (status: number, detail: string) => new HttpError(status, status === 504 ? 'Gateway Timeout' : 'Bad Gateway', detail);
  let html: string;
  try {
    html = invoiceHtml(doc, l);
  } catch {
    throw fail(502, 'Invoice PDF gagal dibuat, coba lagi sebentar');
  }
  let res: Response;
  try {
    res = await fetchFn(serviceUrl('booking') + '/internal/pdf/render', {
      method: 'POST',
      headers: { ...(await serviceHeaders('finance')), 'content-type': 'application/json' },
      body: JSON.stringify({ html, footer_template: invoiceFooterTemplate(doc, l), fixed_date: doc.issuedAt.toISOString() }),
      signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
    });
  } catch (e: any) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw fail(timeout ? 504 : 502, 'Pembuat PDF tidak merespons, coba lagi sebentar');
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('application/pdf') || declared > INVOICE_PDF_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw fail(502, 'Invoice PDF gagal dibuat, coba lagi sebentar');
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch {
    throw fail(502, 'Invoice PDF gagal dibuat, coba lagi sebentar');
  }
  // Keluaran renderer dipercaya sebatas ini: harus PDF utuh dan tidak melampaui batas.
  if (buf.length > INVOICE_PDF_MAX_BYTES || buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail(502, 'Invoice PDF gagal dibuat, coba lagi sebentar');
  return buf;
}

function sendPdf(reply: FastifyReply, fileName: string, pdf: Buffer) {
  return reply
    .header('content-type', 'application/pdf')
    .header('content-disposition', `attachment; filename="${fileName}"`)
    .header('cache-control', 'private, no-store')
    .header('x-content-type-options', 'nosniff')
    .send(pdf);
}

const lang = (req: { query: unknown; headers: Record<string, unknown> }): InvoiceLocale => {
  const q = (req.query as { lang?: string } | undefined)?.lang;
  return q === 'en' || q === 'id' ? q : reqLocale(req);
};

type Log = { error: (o: object, m: string) => void };

/**
 * PDF invoice untuk satu pesanan. Pesanan LUNAS → byte tersimpan permanen (render sekali, lalu semua jalur memakai berkas yang sama;
 * `l` hanya berlaku bila inilah yang merender pertama kali). Belum lunas → render sesaat tanpa disimpan (status/jumlah masih bisa berubah).
 */
export async function invoicePdfFor(
  db: Db,
  product: 'PREMIUM' | 'PRO',
  o: any,
  l: InvoiceLocale,
  opts: { store?: BlobStore; log?: Log } = {},
): Promise<{ pdf: Buffer; fileName: string; number: string }> {
  const number = invoiceNumber(product, o.id, new Date(o.created_at));
  const fileName = invoiceFileName(number);
  const build = async (strict: boolean) => {
    const doc = product === 'PREMIUM' ? premiumDoc(o, await premiumBuyer(o.user_id, strict)) : proDoc(o, await proBuyer(db, o.org_id, strict));
    return renderViaBooking(doc, l);
  };
  if (o.status !== 'PAID' || !o.invoice_id) return { pdf: await build(false), fileName, number };
  const st = await getOrPersistInvoicePdf(db, o.invoice_id, l, () => build(true), opts);
  return { pdf: st.pdf, fileName, number };
}

export async function invoicePdfRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Pengguna: invoice Premium miliknya.
  app.get('/v1/premium/orders/:orderId/invoice.pdf', { preHandler: requireAuth }, async (req, reply) => {
    const { orderId } = req.params as { orderId: string };
    const o = await loadPremiumOrder(db, orderId, req.user!.sub);
    if (!o) throw notFound('Invoice');
    const r = await invoicePdfFor(db, 'PREMIUM', o, lang(req), { log: req.log });
    return sendPdf(reply, r.fileName, r.pdf);
  });

  // Organisasi: invoice RAVE Pro (OWNER/ADMIN/FINANCE).
  app.get('/v1/pro/orgs/:orgId/orders/:orderId/invoice.pdf', { preHandler: requireAuth }, async (req, reply) => {
    const { orgId, orderId } = req.params as { orgId: string; orderId: string };
    const o = await loadProOrder(db, orderId, { orgId, user: req.user! });
    if (!o) throw notFound('Invoice');
    const r = await invoicePdfFor(db, 'PRO', o, lang(req), { log: req.log });
    return sendPdf(reply, r.fileName, r.pdf);
  });

  // Back office (Finance / penagihan).
  // Setiap unduhan admin atas invoice pengguna/organisasi lain dicatat di audit_logs (append-only) SEBELUM berkas dikirim;
  // gagal mencatat = permintaan gagal (tertutup). Hanya metadata (aktor, nomor, pemilik), tanpa isi dokumen.
  const admin = { preHandler: [requireAuth, requirePermission(['finance.view', 'billing.manage'])] };
  const auditDownload = (req: { user: AuthUser | null; ip: string }, o: any, product: 'PREMIUM' | 'PRO', owner: { type: 'user' | 'org'; id: string }) =>
    audit(db, {
      actorId: req.user!.sub,
      action: 'invoice.admin_download',
      entity: product === 'PREMIUM' ? 'premium_order' : 'pro_order',
      entityId: o.id,
      data: { number: invoiceNumber(product, o.id, new Date(o.created_at)), product, invoice_id: o.invoice_id ?? null, status: o.status, owner_type: owner.type, owner_id: owner.id },
      ip: req.ip,
    });
  app.get('/v1/admin/premium/orders/:orderId/invoice.pdf', admin, async (req, reply) => {
    const o = await loadPremiumOrder(db, (req.params as { orderId: string }).orderId, null);
    if (!o) throw notFound('Invoice');
    await auditDownload(req, o, 'PREMIUM', { type: 'user', id: o.user_id });
    const r = await invoicePdfFor(db, 'PREMIUM', o, lang(req), { log: req.log });
    return sendPdf(reply, r.fileName, r.pdf);
  });
  app.get('/v1/admin/pro/orders/:orderId/invoice.pdf', admin, async (req, reply) => {
    const o = await loadProOrder(db, (req.params as { orderId: string }).orderId, null);
    if (!o) throw notFound('Invoice');
    await auditDownload(req, o, 'PRO', { type: 'org', id: o.org_id });
    const r = await invoicePdfFor(db, 'PRO', o, lang(req), { log: req.log });
    return sendPdf(reply, r.fileName, r.pdf);
  });
}
