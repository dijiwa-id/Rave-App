// RAVE Premium — langganan konsumen (B2C) prabayar per periode: Individu, Pelajar, Duo (BRD §4.2).
// Murni (tanpa I/O): harga, pemisahan DPP/PPN, mode perubahan paket, perpanjangan masa — dipakai finance, iam & web.
// Pemilik data: finance = tagihan & siklus hidup langganan; iam = masa member efektif (users.member_*), masa coba, Duo, pelajar.

import { cycleEnd, type BillingCycle, type NumSetting } from './pro.js';

export const PREMIUM_PLANS = ['INDIVIDUAL', 'STUDENT', 'DUO'] as const;
export type PremiumPlan = (typeof PREMIUM_PLANS)[number];
export const PREMIUM_PLAN_LABEL: Record<PremiumPlan, string> = { INDIVIDUAL: 'Individu', STUDENT: 'Pelajar', DUO: 'Duo' };
/** Jumlah akun per paket (Duo = pemilik + 1 anggota undangan). */
export const PREMIUM_SEATS: Record<PremiumPlan, number> = { INDIVIDUAL: 1, STUDENT: 1, DUO: 2 };
export const PREMIUM_PRODUCT = 'rave_premium';

export const PREMIUM_STATUSES = ['ACTIVE', 'PAST_DUE', 'EXPIRED', 'CANCELLED'] as const;
export type PremiumStatus = (typeof PREMIUM_STATUSES)[number];

/** Sumber masa member di iam (users.member_source). NULL = data lama / seed (diperlakukan seperti ADMIN). */
export const MEMBER_SOURCES = ['ADMIN', 'SUBSCRIPTION', 'TRIAL', 'DUO'] as const;
export type MemberSource = (typeof MEMBER_SOURCES)[number];

export const PREMIUM_SETTING = {
  enabled: 'subscription.enabled',
  price: (p: PremiumPlan) => `subscription.price_${p.toLowerCase()}_idr`,
  yearlyDiscount: 'subscription.yearly_discount_pct',
  /** Tarif PPN yang SAMA dengan perhitungan DPP pool royalti (harga Premium sudah termasuk PPN). */
  ppn: 'finance.subscription_ppn_pct',
  trialDays: 'subscription.trial_days',
  graceDays: 'subscription.grace_days',
  reminderDays: 'subscription.renewal_reminder_days',
  studentMonths: 'subscription.student_verify_months',
  checkoutHours: 'subscription.checkout_hours',
} as const;

const round100 = (n: number) => Math.round(n / 100) * 100;

/** Harga satu siklus TERMASUK PPN. Tahunan = 12 × bulanan − diskon tahunan (basis poin), dibulatkan ke Rp100. */
export function premiumPrice(plan: PremiumPlan, cycle: BillingCycle, num: NumSetting): number {
  const monthly = Math.max(0, Math.round(num(PREMIUM_SETTING.price(plan))));
  if (cycle === 'MONTHLY') return monthly;
  const bp = Math.min(9000, Math.max(0, Math.round(num(PREMIUM_SETTING.yearlyDiscount) * 100)));
  return round100((monthly * 12 * (10_000 - bp)) / 10_000);
}

/**
 * Harga termasuk PPN → DPP + PPN (integer rupiah, DPP + PPN = total tepat). DPP = round(total × 100 / (100 + tarif));
 * PPN = sisa — sehingga jurnal selalu seimbang tanpa selisih pembulatan.
 */
export function splitInclusivePpn(total: number, ppnPct: number): { dpp: number; ppn: number } {
  const t = Math.max(0, Math.round(total));
  const bp = Math.max(0, Math.round(ppnPct * 100));
  const dpp = bp === 0 ? t : Math.round((t * 10_000) / (10_000 + bp));
  return { dpp, ppn: t - dpp };
}

export interface PremiumQuote {
  plan: PremiumPlan;
  cycle: BillingCycle;
  /** Harga normal tanpa diskon tahunan (bulanan × 1 atau × 12). */
  list_price: number;
  /** Potongan tahunan (list_price − total). */
  discount: number;
  total: number;
  dpp: number;
  ppn: number;
  ppn_pct: number;
}
export function premiumQuote(plan: PremiumPlan, cycle: BillingCycle, num: NumSetting): PremiumQuote {
  const monthly = Math.max(0, Math.round(num(PREMIUM_SETTING.price(plan))));
  const list = cycle === 'YEARLY' ? monthly * 12 : monthly;
  const total = premiumPrice(plan, cycle, num);
  const ppnPct = num(PREMIUM_SETTING.ppn);
  const { dpp, ppn } = splitInclusivePpn(total, ppnPct);
  return { plan, cycle, list_price: list, discount: Math.max(0, list - total), total, dpp, ppn, ppn_pct: ppnPct };
}

export interface PremiumSubLike {
  status: string;
  current_period_end?: string | Date | null;
  grace_until?: string | Date | null;
}
/** Langganan berbayar masih memberi hak (ACTIVE; PAST_DUE = masa tenggang). Periode NULL = menunggu sinkron iam (aktif). */
export function premiumEntitled(s: PremiumSubLike | null | undefined, now = new Date()): boolean {
  if (!s) return false;
  if (s.status === 'ACTIVE') return !s.current_period_end || new Date(s.current_period_end).getTime() > now.getTime();
  if (s.status === 'PAST_DUE') return !!s.grace_until && new Date(s.grace_until).getTime() > now.getTime();
  return false;
}

/**
 * Mode checkout terhadap langganan berjalan:
 * - NEW: belum/tidak lagi berlangganan, atau dalam masa tenggang → pesanan baru (masa dimulai dari max(sekarang, akhir masa member)).
 * - CURRENT: paket & siklus sama dengan yang berjalan → ditolak (perpanjangan lewat tagihan perpanjangan).
 * - SCHEDULE: paket/siklus lain saat langganan aktif → berlaku di periode berikutnya (tanpa prorata / pengembalian dana).
 */
export function premiumChangeMode(
  sub: (PremiumSubLike & { plan: string; cycle: string; auto_renew?: boolean; next_plan?: string | null; next_cycle?: string | null }) | null | undefined,
  plan: PremiumPlan,
  cycle: BillingCycle,
  now = new Date(),
): 'NEW' | 'CURRENT' | 'SCHEDULE' {
  if (!sub || !premiumEntitled(sub, now) || sub.status === 'PAST_DUE') return 'NEW';
  if (sub.plan === plan && sub.cycle === cycle) return 'CURRENT';
  return 'SCHEDULE';
}

/**
 * Masa member baru setelah pembayaran (dipakai iam, satu-satunya penulis users.member_until):
 * dasar = max(sekarang, akhir masa berbayar/pemberian yang masih berjalan) — sisa masa tidak pernah hangus;
 * anggota Duo yang berlangganan sendiri mulai dari sekarang (masa Duo milik pemilik). Masa tanpa batas tidak diubah.
 */
export function extendMembership(
  cur: { member_type: string; member_until: string | Date | null; member_paid_until?: string | Date | null; member_source?: string | null },
  cycle: BillingCycle,
  now = new Date(),
): { start: Date; until: Date } | null {
  const until = cur.member_until ? new Date(cur.member_until) : null;
  const active = cur.member_type !== 'FREE' && (!until || until.getTime() > now.getTime());
  if (active && !until) return null; // Premium tanpa batas (pemberian tim RAVE)
  let base = now;
  if (active && cur.member_source !== 'DUO') {
    // Dalam masa tenggang member_until > member_paid_until: hari tenggang tidak ikut dihitung (dasar = akhir masa berbayar).
    const paid = cur.member_paid_until ? new Date(cur.member_paid_until) : until!;
    base = new Date(Math.max(now.getTime(), paid.getTime()));
  }
  return { start: base, until: cycleEnd(base, cycle) };
}

/** Berlaku verifikasi pelajar: tanggal disetujui + N bulan kalender (UTC). */
export function studentValidUntil(approvedAt: Date, months: number): Date {
  const d = new Date(approvedAt);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + Math.max(1, Math.round(months)));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** MRR (tanpa PPN) satu pesanan lunas: DPP bulanan, atau DPP tahunan ÷ 12 (dibulatkan ke bawah). */
export const monthlyDpp = (dpp: number, cycle: BillingCycle) => (cycle === 'YEARLY' ? Math.floor(dpp / 12) : dpp);
