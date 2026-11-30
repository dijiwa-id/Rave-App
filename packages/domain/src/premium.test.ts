import { describe, expect, it } from 'vitest';
import { cycleEnd, lifecycleAction } from './pro.js';
import { extendMembership, monthlyDpp, premiumChangeMode, premiumEntitled, premiumPrice, premiumQuote, splitInclusivePpn, studentValidUntil } from './premium.js';

const S: Record<string, number> = {
  'subscription.price_individual_idr': 49_900,
  'subscription.price_student_idr': 24_900,
  'subscription.price_duo_idr': 64_900,
  'subscription.yearly_discount_pct': 17,
  'finance.subscription_ppn_pct': 11,
};
const num = (k: string) => S[k] ?? 0;
const D = (s: string) => new Date(s);

describe('RAVE Premium — harga termasuk PPN', () => {
  it('bulanan = pengaturan; tahunan = 12 × bulanan − 17%, dibulatkan ke Rp100', () => {
    expect(premiumPrice('INDIVIDUAL', 'MONTHLY', num)).toBe(49_900);
    expect(premiumPrice('INDIVIDUAL', 'YEARLY', num)).toBe(497_000); // 598.800 × 0,83 = 497.004
    expect(premiumPrice('STUDENT', 'YEARLY', num)).toBe(248_000); // 298.800 × 0,83 = 248.004
    expect(premiumPrice('DUO', 'YEARLY', num)).toBe(646_400); // 778.800 × 0,83 = 646.404
  });

  it('DPP + PPN = total persis (tanpa selisih pembulatan), PPN 11% dari DPP', () => {
    expect(splitInclusivePpn(49_900, 11)).toEqual({ dpp: 44_955, ppn: 4_945 });
    expect(splitInclusivePpn(24_900, 11)).toEqual({ dpp: 22_432, ppn: 2_468 });
    expect(splitInclusivePpn(64_900, 11)).toEqual({ dpp: 58_468, ppn: 6_432 });
    expect(splitInclusivePpn(497_000, 11)).toEqual({ dpp: 447_748, ppn: 49_252 });
    expect(splitInclusivePpn(10_000, 0)).toEqual({ dpp: 10_000, ppn: 0 });
    // Properti: untuk semua harga 1..200.000, dpp+ppn = total dan |ppn − 11% dpp| ≤ 1.
    for (let t = 1; t <= 200_000; t += 37) {
      const { dpp, ppn } = splitInclusivePpn(t, 11);
      expect(dpp + ppn).toBe(t);
      expect(Number.isInteger(dpp) && Number.isInteger(ppn)).toBe(true);
      expect(Math.abs(ppn - dpp * 0.11)).toBeLessThanOrEqual(1);
    }
  });

  it('quote menyertakan harga normal & potongan tahunan; tarif desimal (11,5%) tetap integer', () => {
    expect(premiumQuote('DUO', 'YEARLY', num)).toEqual({ plan: 'DUO', cycle: 'YEARLY', list_price: 778_800, discount: 132_400, total: 646_400, dpp: 582_342, ppn: 64_058, ppn_pct: 11 });
    const q = premiumQuote('INDIVIDUAL', 'MONTHLY', (k) => (k === 'finance.subscription_ppn_pct' ? 11.5 : num(k)));
    expect(q.dpp + q.ppn).toBe(49_900);
    expect(q.dpp).toBe(44_753);
  });

  it('MRR: tahunan dibagi 12 (dibulatkan ke bawah)', () => {
    expect(monthlyDpp(447_748, 'YEARLY')).toBe(37_312);
    expect(monthlyDpp(44_955, 'MONTHLY')).toBe(44_955);
  });
});

describe('RAVE Premium — perubahan paket & hak', () => {
  const now = D('2026-12-10T00:00:00Z');
  const active = { status: 'ACTIVE', plan: 'INDIVIDUAL', cycle: 'MONTHLY', current_period_end: D('2026-12-20T00:00:00Z'), grace_until: null };
  it('tanpa langganan / berakhir / tenggang → NEW; paket sama → CURRENT; paket/siklus lain → SCHEDULE (periode berikut)', () => {
    expect(premiumChangeMode(null, 'DUO', 'MONTHLY', now)).toBe('NEW');
    expect(premiumChangeMode({ ...active, status: 'EXPIRED' }, 'DUO', 'MONTHLY', now)).toBe('NEW');
    expect(premiumChangeMode({ ...active, status: 'PAST_DUE', grace_until: D('2026-12-15T00:00:00Z') }, 'INDIVIDUAL', 'MONTHLY', now)).toBe('NEW');
    expect(premiumChangeMode(active, 'INDIVIDUAL', 'MONTHLY', now)).toBe('CURRENT');
    expect(premiumChangeMode(active, 'DUO', 'MONTHLY', now)).toBe('SCHEDULE');
    expect(premiumChangeMode(active, 'INDIVIDUAL', 'YEARLY', now)).toBe('SCHEDULE');
    // Menunggu sinkron iam (periode NULL) tetap dianggap aktif.
    expect(premiumChangeMode({ ...active, current_period_end: null }, 'INDIVIDUAL', 'MONTHLY', now)).toBe('CURRENT');
  });
  it('hak: ACTIVE sampai akhir periode; PAST_DUE sampai akhir tenggang', () => {
    expect(premiumEntitled(active, now)).toBe(true);
    expect(premiumEntitled(active, D('2026-12-20T00:00:00Z'))).toBe(false);
    expect(premiumEntitled({ status: 'PAST_DUE', grace_until: D('2026-12-27T00:00:00Z') }, D('2026-12-21T00:00:00Z'))).toBe(true);
    expect(premiumEntitled({ status: 'PAST_DUE', grace_until: D('2026-12-27T00:00:00Z') }, D('2026-12-27T00:00:00Z'))).toBe(false);
  });
});

describe('RAVE Premium — perpanjangan masa member (iam)', () => {
  const now = D('2026-12-10T08:00:00Z');
  it('FREE / kedaluwarsa → mulai sekarang', () => {
    expect(extendMembership({ member_type: 'FREE', member_until: null }, 'MONTHLY', now)).toEqual({ start: now, until: D('2027-01-10T08:00:00Z') });
    expect(extendMembership({ member_type: 'INDIVIDUAL', member_until: D('2026-12-01T00:00:00Z') }, 'YEARLY', now)).toEqual({ start: now, until: D('2027-12-10T08:00:00Z') });
  });
  it('masih aktif (perpanjangan, masa coba, pemberian admin) → dari akhir masa berjalan: sisa tidak hangus', () => {
    const r = extendMembership({ member_type: 'INDIVIDUAL', member_until: D('2026-12-25T00:00:00Z'), member_paid_until: D('2026-12-25T00:00:00Z'), member_source: 'SUBSCRIPTION' }, 'MONTHLY', now);
    expect(r).toEqual({ start: D('2026-12-25T00:00:00Z'), until: D('2027-01-25T00:00:00Z') });
    const trial = extendMembership({ member_type: 'INDIVIDUAL', member_until: D('2026-12-31T00:00:00Z'), member_paid_until: null, member_source: 'TRIAL' }, 'MONTHLY', now);
    expect(trial?.start).toEqual(D('2026-12-31T00:00:00Z'));
  });
  it('dalam masa tenggang → dari sekarang (hari tenggang bukan masa gratis tambahan)', () => {
    const r = extendMembership({ member_type: 'INDIVIDUAL', member_until: D('2026-12-15T00:00:00Z'), member_paid_until: D('2026-12-08T00:00:00Z'), member_source: 'SUBSCRIPTION' }, 'MONTHLY', now);
    expect(r).toEqual({ start: now, until: cycleEnd(now, 'MONTHLY') });
  });
  it('anggota Duo berlangganan sendiri → dari sekarang; Premium tanpa batas → tidak diubah', () => {
    expect(extendMembership({ member_type: 'DUO', member_until: D('2027-03-01T00:00:00Z'), member_source: 'DUO' }, 'MONTHLY', now)?.start).toEqual(now);
    expect(extendMembership({ member_type: 'INDIVIDUAL', member_until: null, member_source: 'ADMIN' }, 'MONTHLY', now)).toBeNull();
  });
  it('tanggal 31 → hari terakhir bulan berikut', () => {
    expect(extendMembership({ member_type: 'FREE', member_until: null }, 'MONTHLY', D('2027-01-31T10:00:00Z'))?.until).toEqual(D('2027-02-28T10:00:00Z'));
  });
});

describe('RAVE Premium — verifikasi pelajar & siklus', () => {
  it('berlaku N bulan kalender', () => {
    expect(studentValidUntil(D('2026-12-10T05:00:00Z'), 12)).toEqual(D('2027-12-10T05:00:00Z'));
    expect(studentValidUntil(D('2026-08-31T05:00:00Z'), 6)).toEqual(D('2027-02-28T05:00:00Z'));
  });
  it('siklus (dipakai bersama RAVE Pro): tagihan N hari sebelum akhir → tenggang → berakhir; berhenti perpanjang → berakhir di akhir periode', () => {
    const end = D('2026-12-20T00:00:00Z');
    const base = { status: 'ACTIVE' as const, source: 'PAID' as const, auto_renew: true, current_period_end: end, grace_until: null, has_open_renewal: false };
    const cfg = { renewalLeadDays: 3 };
    expect(lifecycleAction(base, D('2026-12-16T00:00:00Z'), cfg)).toBe('NONE');
    expect(lifecycleAction(base, D('2026-12-17T00:00:00Z'), cfg)).toBe('ISSUE_RENEWAL');
    expect(lifecycleAction({ ...base, has_open_renewal: true }, D('2026-12-18T00:00:00Z'), cfg)).toBe('NONE');
    expect(lifecycleAction({ ...base, has_open_renewal: true }, end, cfg)).toBe('START_GRACE');
    expect(lifecycleAction({ ...base, status: 'PAST_DUE', grace_until: D('2026-12-27T00:00:00Z'), has_open_renewal: true }, D('2026-12-27T00:00:00Z'), cfg)).toBe('EXPIRE');
    expect(lifecycleAction({ ...base, auto_renew: false }, D('2026-12-17T00:00:00Z'), cfg)).toBe('NONE');
    expect(lifecycleAction({ ...base, auto_renew: false }, end, cfg)).toBe('EXPIRE');
  });
});
