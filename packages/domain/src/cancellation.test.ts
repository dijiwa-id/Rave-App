// Matriks pembatalan (BRD §7.3) — termasuk celah audit go-live B6 (#11).
import { describe, expect, it } from 'vitest';
import { computeCancellation } from './cancellation.js';

const base = { dpPaid: 3_000_000, settlementPaid: 0, fee: 10_000_000 };

describe('computeCancellation', () => {
  it('manajemen membatalkan saat pelunasan telat (AT_RISK): DP hangus ke artis, pelunasan masuk dikembalikan, tanpa denda artis', () => {
    const o = computeCancellation({ ...base, party: 'artist', daysBeforeEvent: 20, settlementPaid: 1_000_000, artistPenaltyPct: 50, settlementLate: true });
    expect(o).toMatchObject({ toArtist: 3_000_000, refundToPromotor: 1_000_000, artistPenalty: 0, rule: 'SETTLEMENT_LATE' });
  });

  it('artis membatalkan biasa (bukan AT_RISK): semua dana kembali ke promotor + denda ditagihkan ke artis', () => {
    const o = computeCancellation({ ...base, party: 'artist', daysBeforeEvent: 20, artistPenaltyPct: 25 });
    expect(o).toMatchObject({ toArtist: 0, refundToPromotor: 3_000_000, artistPenalty: 2_500_000, rule: 'ARTIST_ANYTIME' });
  });

  it('promotor: >30 hari DP hangus 50%; 14–30 hari DP + 50% pelunasan; <14 hari semua hangus', () => {
    expect(computeCancellation({ ...base, party: 'promotor', daysBeforeEvent: 40 })).toMatchObject({ toArtist: 1_500_000, refundToPromotor: 1_500_000 });
    expect(computeCancellation({ ...base, settlementPaid: 4_000_000, party: 'promotor', daysBeforeEvent: 20 })).toMatchObject({ toArtist: 5_000_000, refundToPromotor: 2_000_000 });
    expect(computeCancellation({ ...base, settlementPaid: 4_000_000, party: 'promotor', daysBeforeEvent: 5 })).toMatchObject({ toArtist: 7_000_000, refundToPromotor: 0 });
  });

  it('semua hasil menjaga kekekalan dana: toArtist + refund = total dibayar', () => {
    for (const party of ['promotor', 'artist', 'force_majeure'] as const)
      for (const days of [60, 20, 3])
        for (const late of [false, true]) {
          const i = { ...base, settlementPaid: 2_000_000, party, daysBeforeEvent: days, artistPenaltyPct: 50, incurredCosts: 800_000, settlementLate: late };
          const o = computeCancellation(i);
          expect(o.toArtist + o.refundToPromotor, `${party}/${days}/${late}`).toBe(i.dpPaid + i.settlementPaid);
        }
  });
});
