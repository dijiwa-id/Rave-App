// RAVE Premium — langganan konsumen (B2C) PRABAYAR per periode: Individu, Pelajar, Duo. Pemilik data: finance (tagihan,
// ledger, siklus hidup langganan). Masa member efektif ditulis iam (satu penulis users.member_*).
// Alur: checkout → pesanan + invoice SUBSCRIPTION (metadata.product = rave_premium) → bayar (sandbox/Midtrans, endpoint
// /v1/finance/invoices/:id/*) → processPgEvent: jurnal DPP + utang PPN → applyPaidPremiumOrder → finance.premium.paid →
// iam memperpanjang masa dari max(sekarang, akhir masa berjalan) → iam.user.member_changed (SUBSCRIPTION) → finance
// mencatat akhir periode (cermin) untuk tagihan perpanjangan, masa tenggang & akhir langganan (job premium-lifecycle).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  BILLING_CYCLES,
  PREMIUM_PLANS,
  PREMIUM_PLAN_LABEL,
  PREMIUM_PRODUCT,
  PREMIUM_SEATS,
  PREMIUM_SETTING,
  lifecycleAction,
  monthlyDpp,
  periodRange,
  premiumChangeMode,
  premiumEntitled,
  premiumQuote,
  type BillingCycle,
  type PremiumPlan,
  type PremiumStatus,
} from '@rave/domain';
import { L, fillDaily, type ServiceReport } from '@rave/domain/reports';
import {
  callService,
  conflict,
  idempotent,
  isSuperAdmin,
  notFound,
  publish,
  requireAuth,
  requirePermission,
  requireSuperAdmin,
  settings,
  unprocessable,
  uuidv7,
  type AuthUser,
  type Client,
  type Consumers,
  type Db,
  type Job,
  type ServiceContext,
} from '@rave/service-kit';
import { createInvoice, invoiceView } from './escrow.js';
import { enqueueInvoiceEmail } from './invoice-email.js';
import { serial } from './ledger.js';

export { PREMIUM_PRODUCT };
export const PREMIUM_REVENUE_ACCOUNT = 'revenue:subscription:premium';
export const PPN_OUT_ACCOUNT = 'liability:tax:ppn_out';
const num = (k: string) => settings.num(k);
const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const DAY = 86_400_000;
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const cycleLabel = (c: BillingCycle) => (c === 'YEARLY' ? 'tahunan' : 'bulanan');

/** Profil Premium dari iam (kelayakan checkout, masa member, pelajar, Duo, masa coba). */
export interface PremiumProfile {
  user_id: string;
  deleted: boolean;
  member_type: string;
  member_until: string | null;
  member_paid_until: string | null;
  member_source: string | null;
  active: boolean;
  unlimited: boolean;
  trial: { days: number; used: boolean; available: boolean; reason: string | null; started_at: string | null; ends_at: string | null };
  student: { status: string; verified: boolean; valid_until: string | null; institution: string | null; pending_id: string | null; rejection_reason: string | null };
  duo: { role: 'OWNER' | 'MEMBER' | null; can_invite: boolean; owner: unknown; member: unknown; pending_invite: unknown; invitations: unknown[] };
}
export const premiumProfile = (userId: string) => callService<PremiumProfile>('finance', 'iam', `/internal/premium/users/${userId}`);

// ---------------------------------------------------------------------------------------------------------------------
// Tampilan
// ---------------------------------------------------------------------------------------------------------------------

export function subView(s: any, now = new Date()) {
  if (!s) return null;
  const entitled = premiumEntitled(s, now);
  return {
    user_id: s.user_id,
    plan: s.plan as PremiumPlan,
    plan_label: PREMIUM_PLAN_LABEL[s.plan as PremiumPlan],
    cycle: s.cycle as BillingCycle,
    status: s.status as PremiumStatus,
    entitled,
    /** Akhir masa berbayar (null sesaat setelah pembayaran, menunggu sinkron iam). */
    current_period_end: iso(s.current_period_end),
    grace_until: iso(s.grace_until),
    auto_renew: s.auto_renew as boolean,
    cancel_at_period_end: !s.auto_renew && s.status === 'ACTIVE',
    next_plan: (s.next_plan as PremiumPlan | null) ?? null,
    next_cycle: (s.next_cycle as BillingCycle | null) ?? null,
    started_at: iso(s.started_at),
    cancelled_at: iso(s.cancelled_at),
    ended_at: iso(s.ended_at),
  };
}

export function orderView(o: any, inv?: any) {
  return {
    id: o.id,
    kind: o.kind as 'NEW' | 'RENEWAL',
    plan: o.plan as PremiumPlan,
    plan_label: PREMIUM_PLAN_LABEL[o.plan as PremiumPlan],
    cycle: o.cycle as BillingCycle,
    status: o.status as 'PENDING' | 'PAID' | 'EXPIRED' | 'VOID',
    list_price: Number(o.list_price),
    discount: Math.max(0, Number(o.list_price) - Number(o.total)),
    total: Number(o.total),
    dpp: Number(o.dpp),
    ppn: Number(o.ppn),
    ppn_pct: Number(o.ppn_pct),
    period_start: iso(o.period_start),
    period_end: iso(o.period_end),
    created_at: iso(o.created_at),
    paid_at: iso(o.paid_at),
    note: o.note ?? null,
    invoice: inv ? invoiceView(inv) : null,
  };
}

/** Katalog paket & kebijakan (publik; harga termasuk PPN, dari pengaturan Super Admin). */
export function premiumCatalog() {
  return {
    enabled: settings.bool(PREMIUM_SETTING.enabled),
    currency: 'IDR',
    prices_include_ppn: true,
    ppn_pct: num(PREMIUM_SETTING.ppn),
    yearly_discount_pct: num(PREMIUM_SETTING.yearlyDiscount),
    trial_days: Math.max(0, Math.round(num(PREMIUM_SETTING.trialDays))),
    grace_days: num(PREMIUM_SETTING.graceDays),
    renewal_reminder_days: num(PREMIUM_SETTING.reminderDays),
    student_verify_months: num(PREMIUM_SETTING.studentMonths),
    checkout_hours: num(PREMIUM_SETTING.checkoutHours),
    plans: PREMIUM_PLANS.map((p) => {
      const m = premiumQuote(p, 'MONTHLY', num);
      const y = premiumQuote(p, 'YEARLY', num);
      return {
        plan: p,
        label: PREMIUM_PLAN_LABEL[p],
        seats: PREMIUM_SEATS[p],
        requires_student_verification: p === 'STUDENT',
        monthly: m.total,
        yearly: y.total,
        yearly_per_month: Math.floor(y.total / 12),
        yearly_saving: y.discount,
        quotes: { MONTHLY: m, YEARLY: y },
      };
    }),
  };
}

/** Alasan checkout ditolak berdasarkan profil iam (null = boleh). */
export function checkoutBlock(p: PremiumProfile | null, plan: PremiumPlan | null): { code: string; detail: string } | null {
  if (!p || p.deleted) return { code: 'ACCOUNT_UNAVAILABLE', detail: 'Akun tidak ditemukan' };
  if (p.unlimited) return { code: 'ALREADY_PREMIUM', detail: 'Akun Anda sudah Premium tanpa batas waktu (diberikan tim RAVE)' };
  if (p.duo.role === 'MEMBER') return { code: 'DUO_MEMBER', detail: 'Anda sedang tergabung di Duo milik akun lain — keluar dari Duo terlebih dahulu' };
  if (plan === 'STUDENT' && !p.student.verified)
    return { code: 'STUDENT_VERIFICATION_REQUIRED', detail: 'Paket Pelajar memerlukan verifikasi status pelajar/mahasiswa yang masih berlaku' };
  return null;
}

async function loadSub(c: Client | Db, userId: string, lock = false) {
  const q = `SELECT * FROM premium_subscriptions WHERE user_id=$1${lock ? ' FOR UPDATE' : ''}`;
  return 'one' in c ? (c as Db).one(q, [userId]) : (await (c as Client).query(q, [userId])).rows[0];
}

/** Batalkan pesanan menunggu: pesanan VOID, invoice EXPIRED agar tidak dapat dibayar (bila tetap dibayar → dikembalikan). */
async function voidPending(c: Client, userId: string, note: string, kind?: 'NEW' | 'RENEWAL') {
  const rows = (
    await c.query(
      `UPDATE premium_orders SET status='VOID', note=coalesce(note,'') || $2 WHERE user_id=$1 AND status='PENDING' AND ($3::text IS NULL OR kind=$3) RETURNING invoice_id`,
      [userId, note, kind ?? null],
    )
  ).rows;
  for (const r of rows) if (r.invoice_id) await c.query(`UPDATE invoices SET status='EXPIRED' WHERE id=$1 AND status='PENDING'`, [r.invoice_id]);
}

export async function createPremiumOrder(c: Client, o: { userId: string; kind: 'NEW' | 'RENEWAL'; plan: PremiumPlan; cycle: BillingCycle; dueAt: Date; createdBy?: string | null }) {
  const q = premiumQuote(o.plan, o.cycle, num);
  if (q.total <= 0) throw unprocessable('Harga paket Premium belum diatur — hubungi tim RAVE');
  const id = uuidv7();
  const label = `${o.kind === 'RENEWAL' ? 'Perpanjangan' : 'Langganan'} RAVE Premium ${PREMIUM_PLAN_LABEL[o.plan]} (${cycleLabel(o.cycle)})`;
  const inv = await createInvoice(c, {
    purpose: 'SUBSCRIPTION',
    referenceId: `premium:${id}`,
    escrowAmount: 0,
    feeAmount: q.total,
    payerUserId: o.userId,
    description: label,
    dueAt: o.dueAt,
    // DPP & PPN dibekukan di invoice: jurnal saat lunas memakai angka ini, bukan tarif terkini.
    metadata: { product: PREMIUM_PRODUCT, order_id: id, user_id: o.userId, kind: o.kind, plan: o.plan, cycle: o.cycle, list_price: q.list_price, dpp: q.dpp, ppn: q.ppn, ppn_pct: q.ppn_pct },
  });
  const order = (
    await c.query(
      `INSERT INTO premium_orders (id, user_id, kind, plan, cycle, list_price, total, dpp, ppn, ppn_pct, invoice_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [id, o.userId, o.kind, o.plan, o.cycle, q.list_price, q.total, q.dpp, q.ppn, q.ppn_pct, inv.id, o.createdBy ?? o.userId],
    )
  ).rows[0];
  return { order, inv };
}

// ---------------------------------------------------------------------------------------------------------------------
// Pembayaran (dipanggil dari processPgEvent, dalam transaksinya)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Keputusan untuk pembayaran invoice Premium (sama dengan aturan A1 RAVE Pro):
 * - pesanan PENDING → diterapkan;
 * - pesanan baru EXPIRED (lewat batas bayar), pengguna tidak sedang berlangganan & tidak ada pesanan lain menunggu
 *   → tetap diterapkan (niat jelas, tidak ada keadaan yang tertimpa);
 * - selain itu (VOID karena diganti/dihentikan, sudah lunas, perpanjangan kedaluwarsa) → dana dikembalikan penuh.
 */
export async function premiumPaymentDecision(c: Client, inv: any): Promise<{ apply: true } | { apply: false; reason: string }> {
  const order = (await c.query(`SELECT * FROM premium_orders WHERE invoice_id=$1 FOR UPDATE`, [inv.id])).rows[0];
  if (!order) return { apply: false, reason: 'Pesanan RAVE Premium tidak ditemukan' };
  if (order.status === 'PENDING') return { apply: true };
  if (order.status === 'PAID') return { apply: false, reason: 'Pembayaran ganda untuk tagihan RAVE Premium yang sudah lunas' };
  if (order.status === 'EXPIRED' && order.kind === 'NEW') {
    const sub = await loadSub(c, order.user_id, true);
    const other = (await c.query(`SELECT 1 FROM premium_orders WHERE user_id=$1 AND status='PENDING' AND id<>$2`, [order.user_id, order.id])).rowCount;
    if (!premiumEntitled(sub) && !other) {
      await c.query(`UPDATE premium_orders SET status='PENDING', note=coalesce(note,'') || ' · dibayar setelah batas waktu, tetap diterapkan' WHERE id=$1`, [order.id]);
      return { apply: true };
    }
  }
  return { apply: false, reason: order.status === 'VOID' ? 'Tagihan RAVE Premium sudah dibatalkan/diganti saat dibayar' : 'Tagihan RAVE Premium sudah kedaluwarsa saat dibayar' };
}

/** Jurnal invoice Premium: kas masuk = pendapatan langganan (DPP) + utang PPN keluaran (angka dibekukan di metadata). */
export function premiumRevenueLines(inv: any): { account: string; amount: number }[] {
  const amount = Number(inv.amount);
  const ppn = Math.max(0, Math.min(Number(inv.metadata?.ppn ?? 0), amount));
  const out = [{ account: PREMIUM_REVENUE_ACCOUNT, amount: amount - ppn }];
  if (ppn) out.push({ account: PPN_OUT_ACCOUNT, amount: ppn });
  return out;
}

/** Invoice Premium lunas (setelah jurnal & status PAID, dalam transaksi yang sama): langganan aktif + event ke iam. */
export async function applyPaidPremiumOrder(c: Client, inv: any) {
  const order = (await c.query(`SELECT * FROM premium_orders WHERE invoice_id=$1 FOR UPDATE`, [inv.id])).rows[0];
  if (!order || order.status === 'PAID') return;
  await loadSub(c, order.user_id, true);
  await c.query(
    `INSERT INTO premium_subscriptions (user_id, plan, cycle, status, current_period_end, auto_renew, started_at, activated_at)
     VALUES ($1,$2,$3,'ACTIVE',NULL,true,now(),now())
     ON CONFLICT (user_id) DO UPDATE SET plan=EXCLUDED.plan, cycle=EXCLUDED.cycle, status='ACTIVE', current_period_end=NULL, grace_until=NULL,
       auto_renew=true, next_plan=NULL, next_cycle=NULL, cancelled_at=NULL, cancel_reason=NULL, ended_at=NULL, activated_at=now(), hold_notified_for=NULL,
       started_at=CASE WHEN premium_subscriptions.status IN ('EXPIRED','CANCELLED') THEN now() ELSE premium_subscriptions.started_at END,
       updated_at=now()`,
    [order.user_id, order.plan, order.cycle],
  );
  await c.query(`UPDATE premium_orders SET status='PAID', paid_at=now() WHERE id=$1`, [order.id]);
  await enqueueInvoiceEmail(c, { invoiceId: inv.id, product: 'PREMIUM', orderId: order.id }); // email invoice lunas (idempoten per invoice)
  await publish(c, 'finance.premium.paid', order.user_id, {
    orderId: order.id,
    invoiceId: inv.id,
    userId: order.user_id,
    plan: order.plan,
    cycle: order.cycle,
    kind: order.kind,
    amount: Number(order.total),
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Rute
// ---------------------------------------------------------------------------------------------------------------------

async function userState(db: Db, userId: string) {
  const sub = await db.one(`SELECT * FROM premium_subscriptions WHERE user_id=$1`, [userId]);
  const orders = await db.query(
    `SELECT o.*, row_to_json(i) AS inv FROM premium_orders o LEFT JOIN invoices i ON i.id = o.invoice_id WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT 24`,
    [userId],
  );
  const pending = orders.find((o) => o.status === 'PENDING');
  return { subscription: subView(sub), pending_order: pending ? orderView(pending, pending.inv) : null, orders: orders.map((o) => orderView(o, o.inv)) };
}

function membershipView(p: PremiumProfile | null) {
  if (!p) return null;
  return {
    member_type: p.member_type,
    member_until: p.member_until,
    member_paid_until: p.member_paid_until,
    member_source: p.member_source,
    active: p.active,
    unlimited: p.unlimited,
  };
}

interface CheckoutBody {
  scheduled: boolean;
  subscription: ReturnType<typeof subView>;
  order: ReturnType<typeof orderView> | null;
  invoice: ReturnType<typeof invoiceView> | null;
}

const salesOpen = (u: AuthUser | null) => settings.bool(PREMIUM_SETTING.enabled) || isSuperAdmin(u);

export async function premiumRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Paket & harga (publik). Dengan token: kelayakan pengguna (masa coba, pelajar, Duo, alasan checkout ditolak).
  app.get('/v1/premium/plans', async (req) => {
    const cat = premiumCatalog();
    const u = req.user;
    if (!u || u.roles.includes('service') || !isUuid(u.sub)) return { ...cat, eligibility: null };
    const p = await premiumProfile(u.sub).catch(() => null);
    return {
      ...cat,
      eligibility: p
        ? {
            membership: membershipView(p),
            trial_available: p.trial.available && salesOpen(u),
            trial: p.trial,
            student: p.student,
            duo_role: p.duo.role,
            can_checkout: salesOpen(u) && !checkoutBlock(p, null),
            checkout_block: !salesOpen(u) ? { code: 'PREMIUM_CLOSED', detail: 'Pembelian Premium belum dibuka' } : checkoutBlock(p, null),
          }
        : null,
    };
  });

  await app.register(async (s) => {
    s.addHook('preHandler', requireAuth);

    // Status langganan + masa member (iam) + pesanan menunggu + riwayat tagihan.
    s.get('/v1/premium/me', async (req) => {
      const uid = req.user!.sub;
      const p = await premiumProfile(uid).catch(() => null);
      return { membership: membershipView(p), trial: p?.trial ?? null, student: p?.student ?? null, duo: p?.duo ?? null, ...(await userState(db, uid)) };
    });

    // Riwayat tagihan Premium (pesanan + invoice), terbaru dulu.
    s.get('/v1/premium/orders', async (req) => {
      const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), before: z.string().datetime({ offset: true }).optional() }).parse(req.query ?? {});
      const rows = await db.query(
        `SELECT o.*, row_to_json(i) AS inv FROM premium_orders o LEFT JOIN invoices i ON i.id = o.invoice_id
          WHERE o.user_id=$1 AND ($2::timestamptz IS NULL OR o.created_at < $2) ORDER BY o.created_at DESC LIMIT $3`,
        [req.user!.sub, q.before ?? null, q.limit],
      );
      const data = rows.map((o) => orderView(o, o.inv));
      return { data, next_before: data.length === q.limit ? data[data.length - 1].created_at : null };
    });

    // Checkout: pesanan baru → invoice; paket/siklus lain saat langganan aktif → dijadwalkan ke periode berikutnya.
    s.post('/v1/premium/checkout', async (req, reply) => {
      const b = z.object({ plan: z.enum(PREMIUM_PLANS), cycle: z.enum(BILLING_CYCLES) }).parse(req.body);
      const u = req.user!;
      if (!isUuid(u.sub) || u.roles.includes('service')) throw conflict('Checkout Premium hanya untuk akun pengguna');
      if (!salesOpen(u)) throw conflict('Pembelian Premium belum dibuka', { code: 'PREMIUM_CLOSED' });
      // Kelayakan dibaca dari iam DI LUAR transaksi (tidak ada HTTP saat memegang kunci).
      const prof = await premiumProfile(u.sub);
      const block = checkoutBlock(prof, b.plan);
      if (block) throw (block.code === 'STUDENT_VERIFICATION_REQUIRED' ? unprocessable : conflict)(block.detail, { code: block.code });
      return idempotent<CheckoutBody>(db, req, reply, 'premium-checkout', async (c) => {
        // Satu checkout per pengguna pada satu waktu (klik ganda / dua tab).
        await c.query(`SELECT pg_advisory_xact_lock(hashtext('premium'), hashtext($1))`, [u.sub]);
        const sub = await loadSub(c, u.sub, true);
        const mode = premiumChangeMode(sub, b.plan, b.cycle);
        if (mode === 'CURRENT') throw conflict(sub.auto_renew ? 'Paket ini sudah aktif — tagihan perpanjangan terbit menjelang akhir periode' : 'Paket ini sudah aktif — pilih "Lanjutkan perpanjangan" untuk berlangganan lagi', { code: 'PLAN_CURRENT' });
        if (mode === 'SCHEDULE') {
          // Berlaku di periode berikutnya; memilih paket untuk periode berikut = ingin melanjutkan (perpanjangan aktif lagi).
          const up = (
            await c.query(`UPDATE premium_subscriptions SET next_plan=$2, next_cycle=$3, auto_renew=true, cancelled_at=NULL, cancel_reason=NULL, hold_notified_for=NULL, updated_at=now() WHERE user_id=$1 RETURNING *`, [
              u.sub,
              b.plan,
              b.cycle,
            ])
          ).rows[0];
          await voidPending(c, u.sub, ' · diganti jadwal perubahan paket');
          return { status: 200, body: { scheduled: true, subscription: subView(up), order: null, invoice: null } };
        }
        // Pesanan menunggu dengan paket & siklus sama dipakai ulang (kembali dari halaman bayar / key berbeda).
        const pend = (await c.query(`SELECT o.*, row_to_json(i) AS inv FROM premium_orders o LEFT JOIN invoices i ON i.id=o.invoice_id WHERE o.user_id=$1 AND o.status='PENDING'`, [u.sub])).rows[0];
        if (pend && pend.plan === b.plan && pend.cycle === b.cycle && pend.inv?.status === 'PENDING' && new Date(pend.inv.due_at).getTime() > Date.now())
          return { status: 200, body: { scheduled: false, subscription: subView(sub), order: orderView(pend, pend.inv), invoice: invoiceView(pend.inv) } };
        await voidPending(c, u.sub, ' · diganti checkout baru');
        const due = new Date(Date.now() + num(PREMIUM_SETTING.checkoutHours) * 3600_000);
        const { order, inv } = await createPremiumOrder(c, { userId: u.sub, kind: 'NEW', plan: b.plan, cycle: b.cycle, dueAt: due });
        return { status: 201, body: { scheduled: false, subscription: subView(sub), order: orderView(order, inv), invoice: invoiceView(inv) } };
      });
    });

    // Hentikan perpanjangan: akses tetap sampai akhir periode, tanpa tagihan/pengingat berikutnya.
    s.post('/v1/premium/cancel', async (req) => {
      const uid = req.user!.sub;
      const b = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
      await serial(db, async (c) => {
        const sub = await loadSub(c, uid, true);
        if (!sub || !premiumEntitled(sub)) throw conflict('Tidak ada langganan Premium yang aktif');
        if (sub.status === 'PAST_DUE') {
          // Dalam masa tenggang tidak ada masa berbayar tersisa → berakhir sekarang.
          await c.query(`UPDATE premium_subscriptions SET status='CANCELLED', auto_renew=false, grace_until=NULL, cancelled_at=now(), cancel_reason=$2, ended_at=now(), updated_at=now() WHERE user_id=$1`, [uid, b.reason ?? null]);
          await voidPending(c, uid, ' · langganan dihentikan');
          await publish(c, 'finance.premium.ended', uid, { userId: uid, reason: 'CANCELLED', periodEnd: iso(sub.current_period_end) });
          return;
        }
        await c.query(`UPDATE premium_subscriptions SET auto_renew=false, next_plan=NULL, next_cycle=NULL, cancelled_at=now(), cancel_reason=$2, updated_at=now() WHERE user_id=$1`, [uid, b.reason ?? null]);
        await voidPending(c, uid, ' · perpanjangan dihentikan', 'RENEWAL');
      });
      return userState(db, uid);
    });

    // Lanjutkan perpanjangan (selama periode masih berjalan).
    s.post('/v1/premium/resume', async (req) => {
      const uid = req.user!.sub;
      await serial(db, async (c) => {
        const sub = await loadSub(c, uid, true);
        if (!sub || sub.status !== 'ACTIVE' || !premiumEntitled(sub)) throw conflict('Langganan sudah berakhir — silakan berlangganan kembali');
        if (sub.auto_renew) return;
        await c.query(`UPDATE premium_subscriptions SET auto_renew=true, cancelled_at=NULL, cancel_reason=NULL, hold_notified_for=NULL, updated_at=now() WHERE user_id=$1`, [uid]);
      });
      return userState(db, uid);
    });

    // Batalkan perubahan paket terjadwal.
    s.delete('/v1/premium/scheduled-change', async (req) => {
      const uid = req.user!.sub;
      await serial(db, async (c) => {
        const sub = await loadSub(c, uid, true);
        if (!sub?.next_plan && !sub?.next_cycle) return;
        await c.query(`UPDATE premium_subscriptions SET next_plan=NULL, next_cycle=NULL, updated_at=now() WHERE user_id=$1`, [uid]);
        // Tagihan perpanjangan yang sudah terbit untuk paket terjadwal diganti di putaran job berikutnya.
        await voidPending(c, uid, ' · jadwal perubahan paket dibatalkan', 'RENEWAL');
      });
      return userState(db, uid);
    });
  });

  // ---------- Back Office ----------
  const viewPerm = { preHandler: [requireAuth, requirePermission(['finance.view', 'billing.manage'])] };

  app.get('/v1/admin/premium/subscriptions', viewPerm, async (req) => {
    const q = z
      .object({ status: z.enum(['ACTIVE', 'PAST_DUE', 'EXPIRED', 'CANCELLED', 'ALL']).default('ALL'), plan: z.enum([...PREMIUM_PLANS, 'ALL']).default('ALL'), limit: z.coerce.number().int().min(1).max(300).default(100) })
      .parse(req.query ?? {});
    const rows = await db.query(
      `SELECT s.*, (SELECT count(*) FROM premium_orders o WHERE o.user_id=s.user_id AND o.status='PAID')::int AS paid_orders,
              (SELECT coalesce(sum(total),0) FROM premium_orders o WHERE o.user_id=s.user_id AND o.status='PAID')::bigint AS lifetime_value
         FROM premium_subscriptions s
        WHERE ($1 = 'ALL' OR s.status = $1) AND ($2 = 'ALL' OR s.plan = $2)
        ORDER BY (s.status IN ('ACTIVE','PAST_DUE')) DESC, s.current_period_end ASC NULLS FIRST LIMIT $3`,
      [q.status, q.plan, q.limit],
    );
    const brief = rows.length
      ? await callService<{ data: { id: string; display_name: string; email: string | null }[] }>('finance', 'iam', '/internal/premium/users/brief', { method: 'POST', body: { ids: rows.map((r) => r.user_id) } }).catch(() => ({ data: [] }))
      : { data: [] };
    const who = new Map(brief.data.map((b) => [b.id, b]));
    return {
      summary: await adminSummary(db),
      data: rows.map((r) => ({ ...subView(r), display_name: who.get(r.user_id)?.display_name ?? null, email: who.get(r.user_id)?.email ?? null, paid_orders: r.paid_orders, lifetime_value: Number(r.lifetime_value), cancel_reason: r.cancel_reason })),
    };
  });

  app.get('/v1/admin/premium/users/:userId', viewPerm, async (req) => {
    const { userId } = req.params as { userId: string };
    if (!isUuid(userId)) throw notFound('Pengguna');
    const p = await premiumProfile(userId).catch(() => null);
    return { user_id: userId, membership: membershipView(p), trial: p?.trial ?? null, student: p?.student ?? null, duo: p?.duo ?? null, ...(await userState(db, userId)) };
  });

  // Pendapatan Premium satu periode royalti (bahan angka final "Pendapatan Premium" Finance; tidak mengubah perhitungan otomatis).
  app.get('/v1/admin/premium/revenue', viewPerm, async (req) => {
    const { period } = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Format periode YYYY-MM') }).parse(req.query ?? {});
    return premiumRevenueForPeriod(db, period);
  });

  // Laporan layanan (Super Admin → Pengaturan Layanan → Langganan Premium → Laporan).
  app.get('/v1/admin/reports/premium', { preHandler: requireSuperAdmin }, async (): Promise<ServiceReport> => {
    const k = await adminSummary(db);
    const stats = await callService<any>('finance', 'iam', '/internal/premium/stats').catch(() => null);
    const series = await db.query(
      `SELECT to_char((paid_at AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD') AS date, sum(dpp)::bigint AS value
         FROM premium_orders WHERE status='PAID' AND paid_at >= now() - interval '14 days' GROUP BY 1`,
    );
    const conv = stats && stats.trials_ended > 0 ? Math.round((stats.trials_converted * 1000) / stats.trials_ended) / 10 : 0;
    const rows = await db.query(`SELECT plan, cycle, status, auto_renew, current_period_end, updated_at FROM premium_subscriptions ORDER BY updated_at DESC LIMIT 50`);
    return {
      kpis: [
        { label: L('MRR (tanpa PPN)', 'MRR (excl. VAT)'), value: k.mrr, format: 'idr', tone: 'good' },
        { label: L('Pelanggan berbayar aktif', 'Active paid subscribers'), value: k.active, format: 'num' },
        { label: L('Individu', 'Individual'), value: k.by_plan.INDIVIDUAL, format: 'num' },
        { label: L('Pelajar', 'Student'), value: k.by_plan.STUDENT, format: 'num' },
        { label: L('Duo (pemilik)', 'Duo (owners)'), value: k.by_plan.DUO, format: 'num' },
        { label: L('Anggota Duo', 'Duo members'), value: stats?.duo_members ?? 0, format: 'num' },
        { label: L('Masa coba aktif', 'Active trials'), value: stats?.trials_active ?? 0, format: 'num' },
        { label: L('Konversi coba → bayar', 'Trial → paid conversion'), value: conv, format: 'pct' },
        { label: L('Masa tenggang', 'In grace period'), value: k.past_due, format: 'num', tone: k.past_due ? 'warn' : 'neutral' },
        { label: L('Churn 30 hari', 'Churn 30 days'), value: k.churn_30d, format: 'num', tone: k.churn_30d ? 'bad' : 'neutral' },
        { label: L('Verifikasi pelajar menunggu', 'Student checks pending'), value: stats?.student_pending ?? 0, format: 'num', tone: stats?.student_pending ? 'warn' : 'neutral' },
      ],
      series: { label: L('Pendapatan Premium per hari (DPP)', 'Premium revenue per day (net of VAT)'), format: 'idr', points: fillDaily(series) },
      table: {
        title: L('Langganan Premium terbaru', 'Latest Premium subscriptions'),
        columns: [
          { key: 'plan', label: L('Paket', 'Plan'), format: 'status' },
          { key: 'cycle', label: L('Siklus', 'Cycle'), format: 'status' },
          { key: 'status', label: L('Status', 'Status'), format: 'status' },
          { key: 'current_period_end', label: L('Periode berakhir', 'Period ends'), format: 'date' },
          { key: 'updated_at', label: L('Diperbarui', 'Updated'), format: 'date' },
        ],
        rows,
        empty: L('Belum ada pelanggan Premium berbayar', 'No paid Premium subscribers yet'),
        link: { label: L('Kelola langganan', 'Manage subscriptions'), href: '/admin/premium' },
      },
      generated_at: new Date().toISOString(),
    };
  });
}

export async function adminSummary(db: Db) {
  const k = await db.one(
    `SELECT count(*) FILTER (WHERE status IN ('ACTIVE','PAST_DUE'))::int AS active,
            count(*) FILTER (WHERE status='PAST_DUE')::int AS past_due,
            count(*) FILTER (WHERE status='ACTIVE' AND NOT auto_renew)::int AS cancel_scheduled,
            count(*) FILTER (WHERE status IN ('EXPIRED','CANCELLED') AND coalesce(ended_at, updated_at) > now() - interval '30 days')::int AS churn_30d
       FROM premium_subscriptions`,
  );
  const byPlan = await db.query(`SELECT plan, count(*)::int AS n FROM premium_subscriptions WHERE status IN ('ACTIVE','PAST_DUE') GROUP BY plan`);
  // MRR: DPP pesanan lunas terakhir tiap langganan aktif, dinormalisasi per bulan.
  const mrrRows = await db.query(
    `SELECT DISTINCT ON (o.user_id) o.dpp, o.cycle FROM premium_orders o JOIN premium_subscriptions s ON s.user_id=o.user_id
      WHERE o.status='PAID' AND s.status IN ('ACTIVE','PAST_DUE') ORDER BY o.user_id, o.paid_at DESC`,
  );
  const rev = await db.one(`SELECT coalesce(sum(dpp),0)::bigint AS revenue_30d FROM premium_orders WHERE status='PAID' AND paid_at > now() - interval '30 days'`);
  return {
    active: k?.active ?? 0,
    past_due: k?.past_due ?? 0,
    cancel_scheduled: k?.cancel_scheduled ?? 0,
    churn_30d: k?.churn_30d ?? 0,
    mrr: mrrRows.reduce((a, r) => a + monthlyDpp(Number(r.dpp), r.cycle), 0),
    revenue_30d: Number(rev?.revenue_30d ?? 0),
    by_plan: Object.fromEntries(PREMIUM_PLANS.map((p) => [p, byPlan.find((r) => r.plan === p)?.n ?? 0])) as Record<PremiumPlan, number>,
  };
}

/** Pesanan Premium lunas yang masanya beririsan dengan periode — bahan atribusi royalti per akun (lihat premiumRevenueFromOrders). */
export async function premiumOrdersForPeriod(db: Db, period: string) {
  const { from, to } = periodRange(period);
  const rows = await db.query(
    `SELECT user_id, plan, dpp, period_start, period_end FROM premium_orders WHERE status='PAID' AND period_start < $2 AND period_end > $1`,
    [from, to],
  );
  return rows.map((o) => ({ userId: o.user_id as string, plan: o.plan as PremiumPlan, dpp: Number(o.dpp), periodStart: new Date(o.period_start), periodEnd: new Date(o.period_end) }));
}

/**
 * Pendapatan Premium satu bulan kalender WIB: (a) kas — DPP yang dijurnal ke `revenue:subscription:premium` dalam bulan
 * itu; (b) diakui — DPP tiap pesanan lunas dibagi prorata hari masa yang dibelinya yang jatuh di bulan itu (tahunan
 * tersebar 12 bulan). Informasi untuk Finance; royalti otomatis memakai pesanan yang sama per akun (premiumOrdersForPeriod).
 */
export async function premiumRevenueForPeriod(db: Db, period: string) {
  const [y, m] = period.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1) - 7 * 3600_000);
  const to = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - 7 * 3600_000);
  const cash = await db.one(
    `SELECT coalesce(sum(CASE e.side WHEN 'CREDIT' THEN e.amount ELSE -e.amount END),0)::bigint AS dpp
       FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.txn_id
      WHERE e.account = $1 AND t.created_at >= $2 AND t.created_at < $3`,
    [PREMIUM_REVENUE_ACCOUNT, from, to],
  );
  const orders = await db.query(`SELECT dpp, period_start, period_end FROM premium_orders WHERE status='PAID' AND period_start < $2 AND period_end > $1`, [from, to]);
  let recognized = 0;
  for (const o of orders) {
    const s = new Date(o.period_start).getTime();
    const e = new Date(o.period_end).getTime();
    const overlap = Math.min(e, to.getTime()) - Math.max(s, from.getTime());
    if (e > s && overlap > 0) recognized += Math.floor((Number(o.dpp) * overlap) / (e - s));
  }
  return { period, from: from.toISOString(), to: to.toISOString(), cash_dpp: Number(cash?.dpp ?? 0), recognized_dpp: recognized, orders_overlapping: orders.length };
}

// ---------------------------------------------------------------------------------------------------------------------
// Siklus hidup (job, idempoten, tiap menit)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Satu langkah langganan: terbitkan tagihan perpanjangan `renewal_reminder_days` sebelum periode berakhir (+ pengingat),
 * masa tenggang bila belum dibayar saat periode berakhir, berakhir setelah tenggang. Paket Pelajar tanpa verifikasi
 * yang berlaku sampai awal periode berikut → tagihan DITAHAN (bukan dialihkan ke harga Individu) + pemberitahuan sekali.
 * `studentValidUntil` dibaca dari iam oleh pemanggil (di luar transaksi).
 */
export async function stepPremium(c: Client, userId: string, now = new Date(), ctx: { studentValidUntil?: string | null } = {}) {
  const s = await loadSub(c, userId, true);
  if (!s || !s.current_period_end) return 'NONE';
  const open = (await c.query(`SELECT * FROM premium_orders WHERE user_id=$1 AND status='PENDING' AND kind='RENEWAL'`, [userId])).rows[0];
  const action = lifecycleAction(
    { status: s.status, source: 'PAID', auto_renew: s.auto_renew, current_period_end: new Date(s.current_period_end), grace_until: s.grace_until ? new Date(s.grace_until) : null, has_open_renewal: !!open },
    now,
    { renewalLeadDays: num(PREMIUM_SETTING.reminderDays) },
  );
  const end = new Date(s.current_period_end);
  if (action === 'ISSUE_RENEWAL') {
    const plan = (s.next_plan ?? s.plan) as PremiumPlan;
    const cycle = (s.next_cycle ?? s.cycle) as BillingCycle;
    if (plan === 'STUDENT') {
      const startNext = Math.max(end.getTime(), now.getTime());
      if (!ctx.studentValidUntil || new Date(ctx.studentValidUntil).getTime() <= startNext) {
        if (!s.hold_notified_for || new Date(s.hold_notified_for).getTime() !== end.getTime()) {
          await c.query(`UPDATE premium_subscriptions SET hold_notified_for=$2, updated_at=now() WHERE user_id=$1`, [userId, end]);
          await publish(c, 'finance.premium.renewal_held', userId, { userId, plan, periodEnd: end.toISOString(), reason: 'STUDENT_VERIFICATION' });
        }
        return 'HELD';
      }
    }
    const due = new Date(Math.max(end.getTime(), now.getTime()) + num(PREMIUM_SETTING.graceDays) * DAY);
    await voidPending(c, userId, ' · diganti tagihan perpanjangan');
    const { order, inv } = await createPremiumOrder(c, { userId, kind: 'RENEWAL', plan, cycle, dueAt: due, createdBy: null });
    await publish(c, 'finance.premium.renewal_due', userId, { userId, orderId: order.id, invoiceId: inv.id, plan, cycle, amount: Number(inv.amount), dueAt: due.toISOString(), periodEnd: end.toISOString() });
  } else if (action === 'START_GRACE') {
    const days = num(PREMIUM_SETTING.graceDays);
    const grace = new Date(end.getTime() + Math.max(0, days) * DAY);
    if (days <= 0 || grace.getTime() <= now.getTime()) {
      // Tanpa tenggang (atau tenggang sudah lewat saat job tertunda) → langsung berakhir.
      await c.query(`UPDATE premium_subscriptions SET status='EXPIRED', grace_until=NULL, ended_at=now(), updated_at=now() WHERE user_id=$1`, [userId]);
      await voidPending(c, userId, ' · langganan berakhir');
      await publish(c, 'finance.premium.ended', userId, { userId, reason: 'EXPIRED', periodEnd: end.toISOString() });
      return 'EXPIRE';
    }
    await c.query(`UPDATE premium_subscriptions SET status='PAST_DUE', grace_until=$2, updated_at=now() WHERE user_id=$1`, [userId, grace]);
    await publish(c, 'finance.premium.grace', userId, { userId, periodEnd: end.toISOString(), graceUntil: grace.toISOString() });
  } else if (action === 'EXPIRE') {
    await c.query(`UPDATE premium_subscriptions SET status='EXPIRED', grace_until=NULL, ended_at=now(), updated_at=now() WHERE user_id=$1`, [userId]);
    await voidPending(c, userId, ' · langganan berakhir');
    await publish(c, 'finance.premium.ended', userId, { userId, reason: 'EXPIRED', periodEnd: end.toISOString() });
  }
  return action;
}

export const premiumLifecycleJob: Job = {
  name: 'premium-lifecycle',
  everyMs: 60_000,
  async run({ db, log }) {
    // Checkout yang melewati batas bayar (perpanjangan berlaku sampai akhir tenggang, diakhiri oleh EXPIRE).
    await db.query(
      `WITH x AS (UPDATE premium_orders o SET status='EXPIRED' FROM invoices i
                   WHERE i.id=o.invoice_id AND o.status='PENDING' AND o.kind='NEW' AND i.due_at < now() RETURNING o.invoice_id)
       UPDATE invoices SET status='EXPIRED' WHERE id IN (SELECT invoice_id FROM x) AND status='PENDING'`,
    );
    const subs = await db.query(
      `SELECT s.user_id, coalesce(s.next_plan, s.plan) AS renew_plan,
              EXISTS (SELECT 1 FROM premium_orders o WHERE o.user_id=s.user_id AND o.status='PENDING' AND o.kind='RENEWAL') AS has_open
         FROM premium_subscriptions s
        WHERE s.status IN ('ACTIVE','PAST_DUE') AND s.current_period_end IS NOT NULL
          AND (s.current_period_end <= now() + make_interval(days => $1) OR s.status='PAST_DUE')
        ORDER BY s.current_period_end LIMIT 200`,
      [num(PREMIUM_SETTING.reminderDays)],
    );
    for (const r of subs) {
      try {
        // Verifikasi pelajar dibaca dari iam sebelum transaksi (tidak ada HTTP saat memegang kunci).
        let studentValidUntil: string | null | undefined;
        if (r.renew_plan === 'STUDENT' && !r.has_open) studentValidUntil = (await premiumProfile(r.user_id)).student.valid_until;
        await serial(db, (c) => stepPremium(c, r.user_id, new Date(), { studentValidUntil }));
      } catch (e: any) {
        log.error({ err: e?.message, user: r.user_id }, 'siklus RAVE Premium gagal');
      }
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Consumer
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Cermin masa member dari iam (urut per event id uuidv7; event terlambat diabaikan):
 * - reason SUBSCRIPTION → akhir periode = paidUntil, masa pesanan dicatat;
 * - reason ADMIN (pemberian manual Super Admin) setelah pembayaran terakhir → langganan berbayar diambil alih:
 *   perpanjangan dihentikan, tagihan menunggu dibatalkan (masa member mengikuti keputusan admin).
 */
/** Milidetik dari uuidv7 (48 bit pertama). Dua event pada milidetik yang sama dianggap tidak terlambat (bagian acak tidak berurutan). */
const msOf = (id: string) => id.replace(/-/g, '').slice(0, 12);

export async function onMemberChanged(c: Client, e: { id: string; occurredAt: string; payload: any }) {
  const p = e.payload;
  const sub = await loadSub(c, p.userId, true);
  if (p.orderId && p.reason === 'SUBSCRIPTION')
    await c.query(`UPDATE premium_orders SET period_start=$3, period_end=$4 WHERE id=$1 AND user_id=$2`, [p.orderId, p.userId, p.periodStart ?? null, p.paidUntil ?? null]);
  if (!sub) return 'NONE';
  if (sub.member_event_id && msOf(String(e.id)) < msOf(String(sub.member_event_id))) return 'STALE';
  await c.query(`UPDATE premium_subscriptions SET member_event_id=$2 WHERE user_id=$1`, [p.userId, e.id]);
  if (p.reason === 'SUBSCRIPTION' && p.paidUntil && ['ACTIVE', 'PAST_DUE'].includes(sub.status)) {
    await c.query(`UPDATE premium_subscriptions SET current_period_end=$2, updated_at=now() WHERE user_id=$1`, [p.userId, p.paidUntil]);
    return 'SYNCED';
  }
  if (p.reason === 'ADMIN' && ['ACTIVE', 'PAST_DUE'].includes(sub.status) && new Date(e.occurredAt).getTime() > new Date(sub.activated_at).getTime()) {
    await c.query(
      `UPDATE premium_subscriptions SET status='CANCELLED', auto_renew=false, grace_until=NULL, cancelled_at=now(), ended_at=now(),
              cancel_reason='Masa member diatur manual oleh tim RAVE', updated_at=now() WHERE user_id=$1`,
      [p.userId],
    );
    await voidPending(c, p.userId, ' · masa member diatur manual oleh tim RAVE');
    return 'OVERRIDDEN';
  }
  return 'IGNORED';
}

export function premiumConsumers(): Consumers {
  return {
    'iam.user.member_changed': async (e, tx) => {
      await onMemberChanged(tx, e);
    },
    // Akun dihapus: tidak ada tagihan/perpanjangan lagi (sisa periode tidak dikembalikan — kebijakan hapus akun).
    'iam.user.deleted': async (e, tx) => {
      const uid = e.payload.userId;
      const sub = await loadSub(tx, uid, true);
      if (sub && ['ACTIVE', 'PAST_DUE'].includes(sub.status))
        await tx.query(`UPDATE premium_subscriptions SET status='CANCELLED', auto_renew=false, grace_until=NULL, cancelled_at=now(), ended_at=now(), cancel_reason='Akun dihapus', updated_at=now() WHERE user_id=$1`, [uid]);
      await voidPending(tx, uid, ' · akun dihapus');
    },
  };
}
