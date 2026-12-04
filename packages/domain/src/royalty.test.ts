import { describe, expect, it } from 'vitest';
import { adRevenue, computeRoyalty, periodRange, premiumRevenue, premiumRevenueFromOrders, previousPeriod, scaleTo, splitTrack, statementMath, sumSource } from './royalty.js';
import { allocate } from './money.js';

describe('royalti — periode', () => {
  it('bulan WIB: 1 Nov 00:00 WIB = 31 Okt 17:00 UTC', () => {
    const r = periodRange('2026-11');
    expect(r.from.toISOString()).toBe('2026-10-31T17:00:00.000Z');
    expect(r.to.toISOString()).toBe('2026-11-30T17:00:00.000Z');
    expect(r.days).toBe(30);
    expect(previousPeriod(new Date('2026-12-01T01:00:00Z'))).toBe('2026-11');
    expect(previousPeriod(new Date('2026-11-30T18:00:00Z'))).toBe('2026-11'); // 1 Des WIB
  });
});

describe('royalti — atribusi pendapatan', () => {
  const prices = { INDIVIDUAL: 49_900, STUDENT: 24_900, DUO: 64_900, ppnPct: 11 };
  it('Premium: DPP prorata hari aktif, Duo dibagi dua', () => {
    const { from } = periodRange('2026-11');
    const half = new Date(from.getTime() + 15 * 86_400_000);
    const m = premiumRevenue(
      [
        { userId: 'a', memberType: 'INDIVIDUAL', since: null, until: null },
        { userId: 'b', memberType: 'DUO', since: null, until: null },
        { userId: 'c', memberType: 'INDIVIDUAL', since: half, until: null },
        { userId: 'd', memberType: 'STUDENT', since: null, until: from },
      ],
      prices,
      '2026-11',
    );
    expect(Math.round(m.get('a')!)).toBe(44_955); // 49.900 / 1,11
    expect(Math.round(m.get('b')!)).toBe(29_234);
    expect(Math.round(m.get('c')!)).toBe(22_477);
    expect(m.has('d')).toBe(false);
  });
  it('iklan dibagi menurut impresi; skala ke angka final Finance', () => {
    const ads = adRevenue(1_000, new Map([['x', 3], ['y', 1]]));
    expect(ads.get('x')).toBe(750);
    expect([...scaleTo(ads, 2_000).values()]).toEqual([1_500, 500]);
  });
});

describe('royalti — UCPS hybrid', () => {
  const cfg = { model: 'user_centric' as const, rightsholderSharePct: 65, hybridFloor: 1_000 };
  it('pendapatan pendengar hanya ke lagu yang ia dengar; total persis = floor(65%)', () => {
    const r = computeRoyalty(
      [
        { userId: 'p', premium: 45_000, ads: 0, streams: { niche: 10 } },
        { userId: 'q', premium: 45_000, ads: 0, streams: { hit: 90, niche: 10 } },
      ],
      cfg,
    );
    expect(r.rightsholderPool).toBe(58_500);
    expect(r.tracks.reduce((a, t) => a + sumSource(t.amount), 0)).toBe(58_500);
    const niche = r.tracks.find((t) => t.trackId === 'niche')!;
    // Pro-rata akan memberi niche 20/110; UCPS memberi 29.250 + 2.925.
    expect(sumSource(niche.amount)).toBe(32_175);
    expect(niche.listeners).toBe(2);
  });
  it('pendengar di bawah floor masuk pool pro-rata', () => {
    const r = computeRoyalty(
      [
        { userId: 'f1', premium: 0, ads: 500, streams: { a: 1 } },
        { userId: 'f2', premium: 0, ads: 500, streams: { b: 3 } },
      ],
      cfg,
    );
    expect(r.listeners).toEqual({ direct: 0, pooled: 2, total: 2 });
    expect(r.tracks.find((t) => t.trackId === 'b')!.amount.pool).toBe(487);
    expect(r.rightsholderPool).toBe(650);
  });
  it('model pro-rata: semua pendapatan dikumpulkan', () => {
    const r = computeRoyalty([{ userId: 'p', premium: 10_000, ads: 0, streams: { a: 1, b: 1 } }], { ...cfg, model: 'pro_rata' });
    expect(r.tracks.map((t) => t.amount.pool)).toEqual([3_250, 3_250]);
  });
});

describe('royalti — split & statement', () => {
  it('publishing 20%, sisanya master; jumlah persis', () => {
    const s = splitTrack({ premium: 10_001, ads: 0, pool: 0 }, [
      { type: 'MASTER', party: 'org:a', pct: 65, approved: true },
      { type: 'MASTER', party: 'org:label', pct: 35, approved: true },
      { type: 'PUBLISHING', party: 'email:pencipta@x.id', pct: 100, approved: true },
    ], 20);
    expect(s.held).toBe(false);
    expect(s.lines.reduce((a, l) => a + sumSource(l.amount), 0)).toBe(10_001);
    expect(s.lines.find((l) => l.type === 'PUBLISHING')!.amount.premium).toBe(2_000);
  });
  it('split belum disetujui → ditahan', () => {
    expect(splitTrack({ premium: 100, ads: 0, pool: 0 }, [{ type: 'MASTER', party: 'org:a', pct: 100, approved: false }], 20).held).toBe(true);
  });
  it('statement: cadangan, PPh, ambang terutang dibawa (identitas terjaga)', () => {
    const cfg = { reservePct: 10, withholdingPct: 15, minPayable: 10_000 };
    const a = statementMath(100_000, 0, cfg);
    expect(a).toEqual({ gross: 100_000, reserve: 10_000, withholding: 13_500, carryIn: 0, payable: 76_500, carryOut: 0 });
    const b = statementMath(5_000, 2_000, cfg);
    expect(b.payable).toBe(0);
    expect(b.carryOut).toBe(5_000 - 500 - 675 + 2_000);
    for (const m of [a, b]) expect(m.gross + m.carryIn).toBe(m.reserve + m.withholding + m.payable + m.carryOut);
  });
});

describe('premiumRevenueFromOrders (atribusi dari tagihan nyata)', () => {
  const D = (s: string) => new Date(s);
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  it('bulanan penuh di periode → seluruh DPP ke pembayar', () => {
    const m = premiumRevenueFromOrders([{ userId: 'u1', plan: 'INDIVIDUAL', dpp: 45_000, periodStart: D('2026-10-31T17:00:00Z'), periodEnd: D('2026-11-30T17:00:00Z') }], [], '2026-11');
    expect(Math.round(m.get('u1')!)).toBe(45_000);
  });
  it('tahunan tersebar prorata: satu bulan dari 365 hari', () => {
    const m = premiumRevenueFromOrders([{ userId: 'u1', plan: 'INDIVIDUAL', dpp: 365_000, periodStart: D('2026-05-31T17:00:00Z'), periodEnd: D('2027-05-31T17:00:00Z') }], [], '2026-11');
    expect(Math.round(m.get('u1')!)).toBe(30_000);
  });
  it('pesanan di luar periode tidak dihitung; pesanan tak valid diabaikan', () => {
    const m = premiumRevenueFromOrders(
      [
        { userId: 'u1', plan: 'INDIVIDUAL', dpp: 10_000, periodStart: D('2026-08-31T17:00:00Z'), periodEnd: D('2026-09-30T17:00:00Z') },
        { userId: 'u2', plan: 'INDIVIDUAL', dpp: 0, periodStart: D('2026-10-31T17:00:00Z'), periodEnd: D('2026-11-30T17:00:00Z') },
      ],
      [],
      '2026-11',
    );
    expect(m.size).toBe(0);
  });
  it('Duo: DPP dibagi dua pemilik/anggota selama tautan aktif; total tetap = DPP', () => {
    const o = { userId: 'own', plan: 'DUO' as const, dpp: 60_000, periodStart: D('2026-10-31T17:00:00Z'), periodEnd: D('2026-11-30T17:00:00Z') };
    const full = premiumRevenueFromOrders([o], [{ ownerId: 'own', memberId: 'mem', from: D('2026-10-01T00:00:00Z'), to: null }], '2026-11');
    expect(Math.round(full.get('own')!)).toBe(30_000);
    expect(Math.round(full.get('mem')!)).toBe(30_000);
    // Anggota bergabung di tengah periode → bagian anggota proporsional, sisanya tetap di pemilik.
    const half = premiumRevenueFromOrders([o], [{ ownerId: 'own', memberId: 'mem', from: D('2026-11-15T17:00:00Z'), to: null }], '2026-11');
    expect(Math.round(half.get('mem')!)).toBe(15_000);
    expect(Math.round(total(half))).toBe(60_000);
    // Tanpa tautan → semuanya milik pemilik.
    expect(Math.round(premiumRevenueFromOrders([o], [], '2026-11').get('own')!)).toBe(60_000);
  });
});

describe('ketahanan data tidak valid (bobot 0)', () => {
  it('allocate dengan total bobot 0 membagi rata, jumlah tetap persis, tanpa NaN', () => {
    const r = allocate(100, [{ partyId: 'a', pct: 0 }, { partyId: 'b', pct: 0 }, { partyId: 'c', pct: 0 }]);
    expect(r.reduce((a, x) => a + x.amount, 0)).toBe(100);
    expect(r.every((x) => Number.isInteger(x.amount) && x.amount >= 33)).toBe(true);
  });
  it('splitTrack: share ber-pct 0 diabaikan; grup master semua 0 → ditahan', () => {
    const amt = { premium: 1000, ads: 0, pool: 0 };
    expect(splitTrack(amt, [{ type: 'MASTER', party: 'm', pct: 0, approved: true }], 0).held).toBe(true);
    const ok = splitTrack(amt, [{ type: 'MASTER', party: 'm', pct: 100, approved: true }, { type: 'PUBLISHING', party: 'p', pct: 0, approved: true }], 20);
    expect(ok.held).toBe(false);
    expect(ok.lines.map((l) => l.party)).toEqual(['m']);
    expect(ok.lines[0].amount.premium).toBe(1000);
  });
});
