import type { PremiumPlan } from '@rave/domain/premium';
import type { BillingCycle, Invoice } from '@/lib/types';

/**
 * RAVE Premium (langganan fan B2C) — tipe kontrak docs/API.md §6c + logika tampilan murni (tanpa I/O, dites di
 * premium.test.ts). Harga selalu dari `GET /v1/premium/plans` (diatur Super Admin), bukan konstanta.
 */

export type { PremiumPlan };
export type PremiumStatus = 'ACTIVE' | 'PAST_DUE' | 'EXPIRED' | 'CANCELLED';
export type MemberSource = 'ADMIN' | 'SUBSCRIPTION' | 'TRIAL' | 'DUO';
export type PremiumMemberType = 'FREE' | PremiumPlan;

export interface PremiumQuote {
  plan: PremiumPlan;
  cycle: BillingCycle;
  list_price: number;
  discount: number;
  total: number;
  dpp: number;
  ppn: number;
  ppn_pct: number;
}
export interface PremiumPlanCard {
  plan: PremiumPlan;
  label: string;
  seats: 1 | 2;
  requires_student_verification: boolean;
  monthly: number;
  yearly: number;
  yearly_per_month: number;
  yearly_saving: number;
  quotes: Record<BillingCycle, PremiumQuote>;
}
export interface PremiumMembership {
  member_type: PremiumMemberType;
  member_until: string | null;
  member_paid_until: string | null;
  member_source: MemberSource | null;
  active: boolean;
  unlimited: boolean;
}
export interface PremiumTrial {
  days: number;
  used: boolean;
  available: boolean;
  reason: string | null;
  started_at: string | null;
  ends_at: string | null;
}
export type StudentStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'EXPIRED' | 'REJECTED';
export interface PremiumStudent {
  status: StudentStatus;
  verified: boolean;
  valid_until: string | null;
  institution: string | null;
  pending_id: string | null;
  submitted_at: string | null;
  rejection_reason: string | null;
  verify_months?: number;
}
export interface PremiumDuo {
  role: 'OWNER' | 'MEMBER' | null;
  can_invite: boolean;
  owner: { user_id: string; display_name: string; joined_at: string } | null;
  member: { user_id: string; display_name: string; email: string | null; joined_at: string } | null;
  pending_invite: { id: string; email: string; created_at: string; expires_at: string } | null;
  invitations: { id: string; owner_name: string; created_at: string; expires_at: string }[];
}
export interface PremiumSubscription {
  user_id: string;
  plan: PremiumPlan;
  plan_label: string;
  cycle: BillingCycle;
  status: PremiumStatus;
  entitled: boolean;
  /** null sesaat setelah bayar: menunggu sinkron iam. */
  current_period_end: string | null;
  grace_until: string | null;
  auto_renew: boolean;
  cancel_at_period_end: boolean;
  next_plan: PremiumPlan | null;
  next_cycle: BillingCycle | null;
  started_at: string | null;
  cancelled_at: string | null;
  ended_at: string | null;
}
export type PremiumInvoice = Omit<Invoice, 'purpose'> & { purpose: Invoice['purpose'] | 'SUBSCRIPTION' };
export interface PremiumOrder {
  id: string;
  kind: 'NEW' | 'RENEWAL';
  plan: PremiumPlan;
  plan_label: string;
  cycle: BillingCycle;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'VOID';
  list_price: number;
  discount: number;
  total: number;
  dpp: number;
  ppn: number;
  ppn_pct: number;
  period_start: string | null;
  period_end: string | null;
  created_at: string;
  paid_at: string | null;
  note: string | null;
  invoice: PremiumInvoice | null;
}
export interface PremiumEligibility {
  membership: PremiumMembership;
  trial_available: boolean;
  trial: PremiumTrial;
  student: PremiumStudent;
  duo_role: PremiumDuo['role'];
  can_checkout: boolean;
  checkout_block: { code: string; detail: string } | null;
}
export interface PremiumCatalog {
  enabled: boolean;
  currency: 'IDR';
  prices_include_ppn: boolean;
  ppn_pct: number;
  yearly_discount_pct: number;
  trial_days: number;
  grace_days: number;
  renewal_reminder_days: number;
  student_verify_months: number;
  checkout_hours: number;
  plans: PremiumPlanCard[];
  eligibility: PremiumEligibility | null;
}
export interface PremiumMe {
  membership: PremiumMembership | null;
  trial: PremiumTrial | null;
  student: PremiumStudent | null;
  duo: PremiumDuo | null;
  subscription: PremiumSubscription | null;
  pending_order: PremiumOrder | null;
  orders: PremiumOrder[];
}
export interface PremiumCheckoutResult {
  scheduled: boolean;
  subscription: PremiumSubscription | null;
  order: PremiumOrder | null;
  invoice: PremiumInvoice | null;
}

/** Query key bersama (invalidasi setelah mutasi). */
export const PREMIUM_KEYS = {
  plans: ['premium', 'plans'] as const,
  me: ['premium', 'me'] as const,
  orders: ['premium', 'orders'] as const,
  all: ['premium'] as const,
};

// ---------------------------------------------------------------------------------------------------------------------
// Harga
// ---------------------------------------------------------------------------------------------------------------------

/** Tampilan harga satu paket untuk siklus terpilih: total ditagih, setara per bulan, hemat tahunan (rupiah & %). */
export function priceView(card: Pick<PremiumPlanCard, 'monthly' | 'yearly' | 'yearly_per_month' | 'yearly_saving'>, cycle: BillingCycle) {
  if (cycle === 'MONTHLY') return { total: card.monthly, perMonth: card.monthly, saving: 0, savingPct: 0, list: card.monthly };
  const list = card.monthly * 12;
  const saving = Math.max(0, card.yearly_saving || list - card.yearly);
  return { total: card.yearly, perMonth: card.yearly_per_month || Math.floor(card.yearly / 12), saving, savingPct: list > 0 ? Math.round((saving * 100) / list) : 0, list };
}

/** Persen hemat tahunan terbesar di katalog (label pada toggle siklus); 0 bila tidak ada diskon. */
export function maxYearlySavingPct(plans: PremiumPlanCard[]): number {
  return plans.reduce((m, p) => Math.max(m, priceView(p, 'YEARLY').savingPct), 0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Status langganan & aksi per paket
// ---------------------------------------------------------------------------------------------------------------------

export type PremiumStateKind = 'free' | 'trial' | 'active' | 'ending' | 'grace' | 'duo_member' | 'granted' | 'unlimited' | 'syncing';

/**
 * Ringkasan status akun untuk kartu "Langganan". Urutan: Premium tanpa batas (tim RAVE) → anggota Duo → langganan
 * berbayar (tenggang / berhenti di akhir periode / aktif / menunggu sinkron) → masa coba → pemberian admin → Gratis.
 */
export function premiumState(me: Pick<PremiumMe, 'membership' | 'subscription'> | null | undefined, now = Date.now()): PremiumStateKind {
  const m = me?.membership;
  const sub = me?.subscription;
  if (m?.active && m.unlimited) return 'unlimited';
  if (m?.active && m.member_source === 'DUO') return 'duo_member';
  if (sub?.entitled) {
    if (sub.status === 'PAST_DUE') return 'grace';
    if (!sub.current_period_end) return 'syncing';
    if (!sub.auto_renew) return 'ending';
    return 'active';
  }
  const live = !!m?.active && (!m.member_until || new Date(m.member_until).getTime() > now);
  if (live && m!.member_source === 'TRIAL') return 'trial';
  if (live) return 'granted';
  return 'free';
}

export type PlanAction =
  | { kind: 'login' }
  | { kind: 'current' }
  | { kind: 'schedule' }
  | { kind: 'checkout' }
  | { kind: 'student_required' }
  | { kind: 'blocked'; code: string; detail: string };

/**
 * Aksi tombol kartu paket (cermin `premiumChangeMode` + `checkoutBlock` di server, agar pengguna tidak menekan tombol
 * yang pasti ditolak): tamu → login; diblokir (Duo member/unlimited/penjualan tutup) → alasan; Pelajar belum
 * terverifikasi → verifikasi; paket+siklus sama dengan langganan aktif → "paket kamu"; langganan aktif → dijadwalkan.
 */
export function planAction(
  e: PremiumEligibility | null | undefined,
  sub: Pick<PremiumSubscription, 'plan' | 'cycle' | 'status' | 'entitled'> | null | undefined,
  plan: PremiumPlan,
  cycle: BillingCycle,
): PlanAction {
  if (!e) return { kind: 'login' };
  if (e.checkout_block) return { kind: 'blocked', code: e.checkout_block.code, detail: e.checkout_block.detail };
  if (plan === 'STUDENT' && !e.student.verified) return { kind: 'student_required' };
  if (sub?.entitled && sub.status === 'ACTIVE') {
    if (sub.plan === plan && sub.cycle === cycle) return { kind: 'current' };
    return { kind: 'schedule' };
  }
  return { kind: 'checkout' };
}

/** Masa coba ditawarkan: hanya paket Individu, server bilang tersedia, dan tidak sedang berlangganan. */
export const trialOffered = (e: PremiumEligibility | null | undefined) => !!e?.trial_available && (e.trial?.days ?? 0) > 0;

/** Langganan berbayar aktif & sudah tersinkron (`current_period_end` terisi) dengan paket yang dibeli. */
export function paymentApplied(me: Pick<PremiumMe, 'membership' | 'subscription'> | null | undefined, plan: PremiumPlan): boolean {
  return !!me?.subscription?.entitled && !!me.subscription.current_period_end && me.membership?.member_type === plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bukti pelajar (validasi klien — server tetap memeriksa ukuran & isi berkas)
// ---------------------------------------------------------------------------------------------------------------------

export const STUDENT_DOC_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export type StudentDocType = (typeof STUDENT_DOC_TYPES)[number];
/** Batas server (setelah decode base64). */
export const STUDENT_DOC_MAX_BYTES = 2 * 1024 * 1024;
export const STUDENT_DOC_ACCEPT = '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf';

/** Jenis berkas dari MIME, jatuh ke ekstensi (beberapa peramban/Android mengirim MIME kosong). */
export function studentDocType(f: { name: string; type: string }): StudentDocType | null {
  const t = f.type.toLowerCase();
  if (t === 'image/jpg' || t === 'image/pjpeg') return 'image/jpeg';
  if ((STUDENT_DOC_TYPES as readonly string[]).includes(t)) return t as StudentDocType;
  if (t) return null;
  const ext = f.name.toLowerCase().split('.').pop();
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : ext === 'pdf' ? 'application/pdf' : null;
}

export type StudentDocError = 'empty' | 'type' | 'size';
export function validateStudentDoc(f: { name: string; type: string; size: number }): StudentDocError | null {
  if (!f.size) return 'empty';
  if (!studentDocType(f)) return 'type';
  if (f.size > STUDENT_DOC_MAX_BYTES) return 'size';
  return null;
}

/** Validasi nama sekolah/kampus (3–120 karakter setelah dipangkas, sama dengan server). */
export const institutionValid = (s: string) => s.trim().length >= 3 && s.trim().length <= 120;

/** Ukuran berkas yang terbaca manusia (KB/MB, desimal sesuai bahasa). */
export function fileSize(bytes: number, tag = 'id-ID'): string {
  // MB dibulatkan ke atas (1 desimal): berkas 2,0002 MB tampil "2,1 MB", bukan "2 MB" yang membingungkan di batas 2 MB.
  if (bytes >= 1024 * 1024) return `${(Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toLocaleString(tag, { maximumFractionDigits: 1 })} MB`;
  return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString(tag)} KB`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Galat & tautan
// ---------------------------------------------------------------------------------------------------------------------

export const PREMIUM_ERROR_CODES = ['PREMIUM_CLOSED', 'ALREADY_PREMIUM', 'DUO_MEMBER', 'PLAN_CURRENT', 'TRIAL_UNAVAILABLE', 'DUO_OWNER_REQUIRED', 'STUDENT_VERIFICATION_REQUIRED'] as const;
export type PremiumErrorCode = (typeof PREMIUM_ERROR_CODES)[number];

/** Kode galat Premium dari Problem Details (`code` di body), null bila bukan galat Premium yang dikenal. */
export function premiumErrorCode(e: unknown): PremiumErrorCode | null {
  const c = (e as { problem?: { code?: unknown } } | null)?.problem?.code;
  return typeof c === 'string' && (PREMIUM_ERROR_CODES as readonly string[]).includes(c) ? (c as PremiumErrorCode) : null;
}

/**
 * Pesan galat untuk pengguna: `detail` dari server bila ada (sudah manusiawi & paling spesifik, mis. "penerima masih
 * Premium sendiri"), lalu pesan kamus per kode/status, lalu cadangan.
 */
export function premiumErrorText(e: unknown, dict: { codes: Partial<Record<PremiumErrorCode, string>>; rateLimited: string; unreachable: string }, fallback: string): string {
  const err = e as { status?: number; problem?: { detail?: unknown }; message?: unknown } | null;
  const detail = typeof err?.problem?.detail === 'string' ? err.problem.detail : null;
  if (detail) return detail;
  const code = premiumErrorCode(e);
  if (code && dict.codes[code]) return dict.codes[code]!;
  if (err?.status === 429) return dict.rateLimited;
  if (err?.status === 502 || err?.status === 504) return dict.unreachable;
  return typeof err?.message === 'string' && err.message ? err.message : fallback;
}

/** Bagian pengaturan fan untuk pengelolaan langganan. */
export const SUBSCRIPTION_SETTINGS_PATH = '/app/settings#subscription';

/**
 * Tautan notifikasi Premium (notification service menyimpan `/premium` dan `/premium?duo=<id>`): diarahkan ke bagian
 * "Langganan" di Pengaturan (status, tagihan, pelajar, Duo). Undangan Duo tetap membawa id-nya agar disorot.
 * Tautan lain dikembalikan apa adanya.
 */
export function premiumNotificationLink(link: string): string {
  const m = /^\/premium(?:\?([^#]*))?$/.exec(link);
  if (!m) return link;
  const duo = new URLSearchParams(m[1] ?? '').get('duo');
  return duo ? `/app/settings?duo=${encodeURIComponent(duo)}#subscription` : SUBSCRIPTION_SETTINGS_PATH;
}
