import { describe, expect, it } from 'vitest';
import {
  fileSize,
  institutionValid,
  maxYearlySavingPct,
  paymentApplied,
  planAction,
  premiumErrorCode,
  premiumErrorText,
  premiumNotificationLink,
  premiumState,
  priceView,
  STUDENT_DOC_MAX_BYTES,
  studentDocType,
  trialOffered,
  validateStudentDoc,
  type PremiumEligibility,
  type PremiumMe,
  type PremiumPlanCard,
} from './premium';

// Angka katalog default (docs/API.md §6c): Individu 49.900/bln, tahunan 497.000 (diskon 17%, dibulatkan Rp100).
const individual = { monthly: 49_900, yearly: 497_000, yearly_per_month: 41_416, yearly_saving: 101_800 } as PremiumPlanCard;
const student = { monthly: 24_900, yearly: 248_000, yearly_per_month: 20_666, yearly_saving: 50_800 } as PremiumPlanCard;

const elig = (o: Partial<PremiumEligibility> = {}): PremiumEligibility => ({
  membership: { member_type: 'FREE', member_until: null, member_paid_until: null, member_source: null, active: false, unlimited: false },
  trial_available: false,
  trial: { days: 30, used: false, available: false, reason: null, started_at: null, ends_at: null },
  student: { status: 'NONE', verified: false, valid_until: null, institution: null, pending_id: null, submitted_at: null, rejection_reason: null },
  duo_role: null,
  can_checkout: true,
  checkout_block: null,
  ...o,
});
const future = new Date(Date.now() + 86_400_000 * 10).toISOString();
const past = new Date(Date.now() - 86_400_000).toISOString();
const sub = (o: Partial<NonNullable<PremiumMe['subscription']>> = {}) =>
  ({ plan: 'INDIVIDUAL', cycle: 'MONTHLY', status: 'ACTIVE', entitled: true, current_period_end: future, auto_renew: true, grace_until: null, ...o }) as NonNullable<PremiumMe['subscription']>;
const member = (o: Partial<NonNullable<PremiumMe['membership']>> = {}) =>
  ({ member_type: 'INDIVIDUAL', member_until: future, member_paid_until: future, member_source: 'SUBSCRIPTION', active: true, unlimited: false, ...o }) as NonNullable<PremiumMe['membership']>;

describe('premium — harga', () => {
  it('bulanan: total = per bulan, tanpa hemat', () => {
    expect(priceView(individual, 'MONTHLY')).toEqual({ total: 49_900, perMonth: 49_900, saving: 0, savingPct: 0, list: 49_900 });
  });
  it('tahunan: total tahunan, setara per bulan, hemat rupiah & persen dari 12 × bulanan', () => {
    const v = priceView(individual, 'YEARLY');
    expect(v.total).toBe(497_000);
    expect(v.perMonth).toBe(41_416);
    expect(v.list).toBe(598_800);
    expect(v.saving).toBe(101_800);
    expect(v.savingPct).toBe(17);
  });
  it('tahunan tanpa field hemat dari server → dihitung dari selisih', () => {
    expect(priceView({ monthly: 10_000, yearly: 120_000, yearly_per_month: 0, yearly_saving: 0 }, 'YEARLY')).toMatchObject({ saving: 0, savingPct: 0, perMonth: 10_000 });
  });
  it('label toggle memakai persen hemat terbesar; harga 0 tidak membagi nol', () => {
    expect(maxYearlySavingPct([individual, student])).toBe(17);
    expect(maxYearlySavingPct([{ monthly: 0, yearly: 0, yearly_per_month: 0, yearly_saving: 0 } as PremiumPlanCard])).toBe(0);
  });
});

describe('premium — status & aksi', () => {
  it('status akun', () => {
    expect(premiumState(null)).toBe('free');
    expect(premiumState({ membership: member({ member_until: null, unlimited: true, member_source: 'ADMIN' }), subscription: null })).toBe('unlimited');
    expect(premiumState({ membership: member({ member_type: 'DUO', member_source: 'DUO' }), subscription: null })).toBe('duo_member');
    expect(premiumState({ membership: member(), subscription: sub() })).toBe('active');
    expect(premiumState({ membership: member(), subscription: sub({ auto_renew: false }) })).toBe('ending');
    expect(premiumState({ membership: member(), subscription: sub({ status: 'PAST_DUE', grace_until: future }) })).toBe('grace');
    expect(premiumState({ membership: member({ member_type: 'FREE', active: false }), subscription: sub({ current_period_end: null }) })).toBe('syncing');
    expect(premiumState({ membership: member({ member_source: 'TRIAL' }), subscription: null })).toBe('trial');
    expect(premiumState({ membership: member({ member_source: 'ADMIN' }), subscription: null })).toBe('granted');
    expect(premiumState({ membership: member({ member_until: past }), subscription: sub({ entitled: false, status: 'EXPIRED' }) })).toBe('free');
  });

  it('aksi kartu paket mengikuti aturan server', () => {
    expect(planAction(null, null, 'INDIVIDUAL', 'MONTHLY')).toEqual({ kind: 'login' });
    expect(planAction(elig({ checkout_block: { code: 'DUO_MEMBER', detail: 'keluar dulu' } }), null, 'INDIVIDUAL', 'MONTHLY')).toEqual({ kind: 'blocked', code: 'DUO_MEMBER', detail: 'keluar dulu' });
    expect(planAction(elig(), null, 'STUDENT', 'MONTHLY')).toEqual({ kind: 'student_required' });
    expect(planAction(elig({ student: { ...elig().student, verified: true, status: 'APPROVED' } }), null, 'STUDENT', 'YEARLY')).toEqual({ kind: 'checkout' });
    expect(planAction(elig(), sub(), 'INDIVIDUAL', 'MONTHLY')).toEqual({ kind: 'current' });
    expect(planAction(elig(), sub(), 'INDIVIDUAL', 'YEARLY')).toEqual({ kind: 'schedule' });
    expect(planAction(elig(), sub(), 'DUO', 'MONTHLY')).toEqual({ kind: 'schedule' });
    // Masa tenggang: checkout baru (bukan jadwal), sama seperti premiumChangeMode.
    expect(planAction(elig(), sub({ status: 'PAST_DUE' }), 'INDIVIDUAL', 'MONTHLY')).toEqual({ kind: 'checkout' });
    expect(planAction(elig(), sub({ entitled: false, status: 'EXPIRED' }), 'INDIVIDUAL', 'MONTHLY')).toEqual({ kind: 'checkout' });
  });

  it('masa coba hanya bila server menyatakan tersedia dan hari > 0', () => {
    expect(trialOffered(null)).toBe(false);
    expect(trialOffered(elig({ trial_available: true }))).toBe(true);
    expect(trialOffered(elig({ trial_available: true, trial: { ...elig().trial, days: 0 } }))).toBe(false);
  });

  it('pembayaran dianggap berlaku setelah iam menyinkronkan periode & jenis member', () => {
    expect(paymentApplied({ membership: member(), subscription: sub() }, 'INDIVIDUAL')).toBe(true);
    expect(paymentApplied({ membership: member(), subscription: sub({ current_period_end: null }) }, 'INDIVIDUAL')).toBe(false);
    expect(paymentApplied({ membership: member({ member_type: 'FREE' }), subscription: sub() }, 'INDIVIDUAL')).toBe(false);
  });
});

describe('premium — bukti pelajar', () => {
  it('jenis dari MIME atau ekstensi', () => {
    expect(studentDocType({ name: 'ktm.JPG', type: 'image/jpeg' })).toBe('image/jpeg');
    expect(studentDocType({ name: 'ktm.jpg', type: 'image/jpg' })).toBe('image/jpeg');
    expect(studentDocType({ name: 'kartu.pdf', type: '' })).toBe('application/pdf');
    expect(studentDocType({ name: 'kartu.png', type: '' })).toBe('image/png');
    expect(studentDocType({ name: 'kartu.heic', type: 'image/heic' })).toBeNull();
    expect(studentDocType({ name: 'kartu.webp', type: '' })).toBeNull();
  });
  it('ukuran maks 2 MB & berkas kosong ditolak', () => {
    expect(validateStudentDoc({ name: 'a.png', type: 'image/png', size: 1000 })).toBeNull();
    expect(validateStudentDoc({ name: 'a.png', type: 'image/png', size: STUDENT_DOC_MAX_BYTES })).toBeNull();
    expect(validateStudentDoc({ name: 'a.png', type: 'image/png', size: STUDENT_DOC_MAX_BYTES + 1 })).toBe('size');
    expect(validateStudentDoc({ name: 'a.gif', type: 'image/gif', size: 10 })).toBe('type');
    expect(validateStudentDoc({ name: 'a.pdf', type: 'application/pdf', size: 0 })).toBe('empty');
  });
  it('nama institusi 3–120 karakter', () => {
    expect(institutionValid('  UI ')).toBe(false);
    expect(institutionValid('ITB')).toBe(true);
    expect(institutionValid('x'.repeat(121))).toBe(false);
  });
  it('ukuran berkas terbaca', () => {
    expect(fileSize(500)).toBe('1 KB');
    expect(fileSize(1536 * 1024, 'en-US')).toBe('1.5 MB');
    expect(fileSize(2 * 1024 * 1024 + 170, 'id-ID')).toBe('2,1 MB');
  });
});

describe('premium — galat & tautan', () => {
  const dict = { codes: { PREMIUM_CLOSED: 'Belum dibuka', DUO_MEMBER: 'Keluar dari Duo dulu' }, rateLimited: 'Terlalu sering', unreachable: 'Coba lagi' };
  const err = (status: number, problem: Record<string, unknown> = {}) => Object.assign(new Error(String(problem.detail ?? `HTTP ${status}`)), { status, problem });
  it('membaca kode Premium yang dikenal', () => {
    expect(premiumErrorCode(err(409, { code: 'ALREADY_PREMIUM' }))).toBe('ALREADY_PREMIUM');
    expect(premiumErrorCode(err(409, { code: 'X' }))).toBeNull();
    expect(premiumErrorCode(null)).toBeNull();
  });
  it('detail server diutamakan, lalu kamus per kode/status', () => {
    expect(premiumErrorText(err(409, { code: 'ALREADY_PREMIUM', detail: 'Akun Anda masih Premium' }), dict, 'x')).toBe('Akun Anda masih Premium');
    expect(premiumErrorText(err(409, { code: 'DUO_MEMBER' }), dict, 'x')).toBe('Keluar dari Duo dulu');
    expect(premiumErrorText(err(429), dict, 'x')).toBe('Terlalu sering');
    expect(premiumErrorText(err(504), dict, 'x')).toBe('Coba lagi');
    expect(premiumErrorText(null, dict, 'cadangan')).toBe('cadangan');
  });
  it('tautan notifikasi /premium → bagian Langganan di Pengaturan', () => {
    expect(premiumNotificationLink('/premium')).toBe('/app/settings#subscription');
    expect(premiumNotificationLink('/premium?duo=0190-abc')).toBe('/app/settings?duo=0190-abc#subscription');
    expect(premiumNotificationLink('/studio/finance')).toBe('/studio/finance');
    expect(premiumNotificationLink('/premium-lain')).toBe('/premium-lain');
  });
});
