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
} from '@rave/service-kit';
import { invoiceFileName, invoiceFooterTemplate, invoiceHtml, invoiceNumber, type InvoiceDoc, type InvoiceLocale } from './invoice-doc.js';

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

export function premiumDoc(o: any, buyer: { name: string; email: string | null }): InvoiceDoc {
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
    buyer: { ...buyer, label: 'user' },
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

async function premiumBuyer(userId: string) {
  const r = await callService<{ data: { id: string; display_name: string; email: string | null }[] }>('finance', 'iam', '/internal/premium/users/brief', {
    method: 'POST',
    body: { ids: [userId] },
  }).catch(() => ({ data: [] as { id: string; display_name: string; email: string | null }[] }));
  const b = r.data.find((x) => x.id === userId);
  return { name: b?.display_name || '—', email: b?.email ?? null };
}

async function proBuyer(db: Db, orgId: string) {
  const o = await callService<{ name?: string }>('finance', 'iam', `/internal/orgs/${orgId}`).catch(() => null);
  if (o?.name) return { name: o.name };
  const s = await db.one(`SELECT org_name FROM pro_subscriptions WHERE org_id=$1`, [orgId]);
  return { name: s?.org_name || '—' };
}

/** HTML → PDF lewat renderer booking. Batas waktu lebih longgar dari callService (Chromium dingin bisa 2–5 dtk). */
export async function renderViaBooking(doc: InvoiceDoc, l: InvoiceLocale): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(serviceUrl('booking') + '/internal/pdf/render', {
      method: 'POST',
      headers: { ...(await serviceHeaders('finance')), 'content-type': 'application/json' },
      body: JSON.stringify({ html: invoiceHtml(doc, l), footer_template: invoiceFooterTemplate(doc, l), fixed_date: doc.issuedAt.toISOString() }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e: any) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw new HttpError(timeout ? 504 : 502, timeout ? 'Gateway Timeout' : 'Bad Gateway', 'Pembuat PDF tidak merespons, coba lagi sebentar');
  }
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('application/pdf')) {
    throw new HttpError(502, 'Bad Gateway', 'Invoice PDF gagal dibuat, coba lagi sebentar');
  }
  return Buffer.from(await res.arrayBuffer());
}

function sendPdf(reply: FastifyReply, doc: InvoiceDoc, pdf: Buffer) {
  return reply
    .header('content-type', 'application/pdf')
    .header('content-disposition', `attachment; filename="${invoiceFileName(doc.number)}"`)
    .header('cache-control', 'private, no-store')
    .header('x-content-type-options', 'nosniff')
    .send(pdf);
}

const lang = (req: { query: unknown; headers: Record<string, unknown> }): InvoiceLocale => {
  const q = (req.query as { lang?: string } | undefined)?.lang;
  return q === 'en' || q === 'id' ? q : reqLocale(req);
};

export async function invoicePdfRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Pengguna: invoice Premium miliknya.
  app.get('/v1/premium/orders/:orderId/invoice.pdf', { preHandler: requireAuth }, async (req, reply) => {
    const { orderId } = req.params as { orderId: string };
    const o = await loadPremiumOrder(db, orderId, req.user!.sub);
    if (!o) throw notFound('Invoice');
    const doc = premiumDoc(o, await premiumBuyer(o.user_id));
    return sendPdf(reply, doc, await renderViaBooking(doc, lang(req)));
  });

  // Organisasi: invoice RAVE Pro (OWNER/ADMIN/FINANCE).
  app.get('/v1/pro/orgs/:orgId/orders/:orderId/invoice.pdf', { preHandler: requireAuth }, async (req, reply) => {
    const { orgId, orderId } = req.params as { orgId: string; orderId: string };
    const o = await loadProOrder(db, orderId, { orgId, user: req.user! });
    if (!o) throw notFound('Invoice');
    const doc = proDoc(o, await proBuyer(db, o.org_id));
    return sendPdf(reply, doc, await renderViaBooking(doc, lang(req)));
  });

  // Back office (Finance / penagihan).
  const admin = { preHandler: [requireAuth, requirePermission(['finance.view', 'billing.manage'])] };
  app.get('/v1/admin/premium/orders/:orderId/invoice.pdf', admin, async (req, reply) => {
    const o = await loadPremiumOrder(db, (req.params as { orderId: string }).orderId, null);
    if (!o) throw notFound('Invoice');
    const doc = premiumDoc(o, await premiumBuyer(o.user_id));
    return sendPdf(reply, doc, await renderViaBooking(doc, lang(req)));
  });
  app.get('/v1/admin/pro/orders/:orderId/invoice.pdf', admin, async (req, reply) => {
    const o = await loadProOrder(db, (req.params as { orderId: string }).orderId, null);
    if (!o) throw notFound('Invoice');
    const doc = proDoc(o, await proBuyer(db, o.org_id));
    return sendPdf(reply, doc, await renderViaBooking(doc, lang(req)));
  });
}
