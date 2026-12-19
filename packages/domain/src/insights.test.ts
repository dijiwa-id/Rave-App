import { describe, expect, it } from 'vitest';
import { INSIGHTS_K_MIN as K, fillRate, hideSmallRecord, nullIfSmall, roundNoise, suppressGroup } from './insights.js';

const ok = (x: number | null) => x === null || x === 0 || x >= K;

describe('suppressGroup — suppresi komplementer', () => {
  it('residu kecil menarik sel terlihat terkecil sampai ≥ k', () => {
    const r = suppressGroup([{ key: 'a', count: 40 }, { key: 'b', count: 12 }, { key: 'c', count: 3 }]);
    // other awal 3 (<k) → b (12) dilebur → 15
    expect(r.kept.map((c) => c.key)).toEqual(['a']);
    expect(r.other).toBe(15);
  });
  it('unknown kecil dilebur ke other; unknown besar dibulatkan kelipatan 5', () => {
    const a = suppressGroup([{ key: 'a', count: 50 }, { key: 'b', count: 20 }], 4);
    expect(a.unknown).toBe(0);
    expect(a.kept.map((c) => c.key)).toEqual(['a']); // b ikut dilebur agar other ≥ k
    expect(a.other).toBe(25); // 4 + 20 = 24 → 25
    expect(suppressGroup([{ key: 'a', count: 50 }], 23).unknown).toBe(25);
  });
  it('seluruh data < k → other null, tak ada angka kecil yang bocor', () => {
    expect(suppressGroup([{ key: 'a', count: 3 }, { key: 'b', count: 2 }])).toEqual({ kept: [], other: null, unknown: 0 });
    expect(suppressGroup([], 3)).toEqual({ kept: [], other: null, unknown: 0 });
  });
  it('tanpa residu → other 0 tepat', () => {
    expect(suppressGroup([{ key: 'a', count: 30 }])).toEqual({ kept: [{ key: 'a', count: 30 }], other: 0, unknown: 0 });
  });
  it('regresi acak: setiap sel/residu ∈ {0} ∪ [k,∞) atau null; total terjaga (kecuali pembulatan ≤ 2 per residu)', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 2000; i++) {
      const cells = Array.from({ length: Math.floor(rnd() * 8) }, (_, j) => ({ key: String(j), count: 1 + Math.floor(rnd() * 40) }));
      const unknown = Math.floor(rnd() * 30);
      const r = suppressGroup(cells, unknown);
      for (const c of r.kept) expect(c.count).toBeGreaterThanOrEqual(K);
      expect(ok(r.other), JSON.stringify({ cells, unknown, r })).toBe(true);
      expect(ok(r.unknown), JSON.stringify({ cells, unknown, r })).toBe(true);
      if (r.other !== null) expect(r.other % 5).toBe(0);
      expect(r.unknown % 5).toBe(0);
      if (r.other !== null) {
        const total = cells.reduce((a, c) => a + c.count, 0) + unknown;
        const shown = r.kept.reduce((a, c) => a + c.count, 0) + r.other + r.unknown;
        expect(Math.abs(shown - total)).toBeLessThanOrEqual(5);
      }
    }
  });
});

describe('fillRate / nullIfSmall / roundNoise', () => {
  it('fill_rate 2 desimal; null bila terisi atau komplemen < k', () => {
    expect(fillRate(60, 100)).toBe(0.6);
    expect(fillRate(100, 100)).toBe(1);
    expect(fillRate(0, 100)).toBe(0);
    expect(fillRate(95, 100)).toBeNull(); // komplemen 5 < k
    expect(fillRate(4, 100)).toBeNull(); // terisi 4 < k
    expect(fillRate(0, 0)).toBeNull();
  });
  it('nullIfSmall & roundNoise', () => {
    expect([0, 1, 9, 10, 11].map((x) => nullIfSmall(x))).toEqual([0, null, null, 10, 11]);
    expect([0, 10, 12, 13, 47].map((x) => roundNoise(x))).toEqual([0, 10, 10, 15, 45]);
    expect(roundNoise(11, 12)).toBe(15); // tidak turun di bawah k
  });
});

describe('hideSmallRecord — komplementer total vs rincian', () => {
  it('tepat satu sel kecil → sel terlihat terkecil ikut disembunyikan sampai jumlah tersembunyi ≥ k', () => {
    const r = hideSmallRecord({ INDIVIDUAL: 3, STUDENT: 14, DUO: 40 });
    expect(r.values).toEqual({ INDIVIDUAL: null, STUDENT: null, DUO: 40 });
    const total = 57;
    expect(total - (r.values.DUO as number)).toBeGreaterThanOrEqual(K); // pengurangan tak membuka sel kecil
  });
  it('jumlah tersembunyi sudah ≥ k → tidak ada sel tambahan; nol tetap nol', () => {
    expect(hideSmallRecord({ a: 4, b: 6, c: 30, d: 0 }).values).toEqual({ a: null, b: null, c: 30, d: 0 });
  });
  it('tak ada yang tersembunyi → apa adanya; semua kecil → semua null', () => {
    expect(hideSmallRecord({ a: 12, b: 30 }).values).toEqual({ a: 12, b: 30 });
    expect(hideSmallRecord({ a: 1, b: 2 }).values).toEqual({ a: null, b: null });
  });
  it('regresi acak: jumlah tersembunyi selalu 0 atau ≥ k kecuali seluruh data < k', () => {
    let seed = 99;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 2000; i++) {
      const rec = Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, j) => [`k${j}`, Math.floor(rnd() * 30)]));
      const { values } = hideSmallRecord(rec);
      const hiddenSum = Object.entries(rec).filter(([key]) => values[key] === null).reduce((a, [, v]) => a + v, 0);
      const all = Object.values(rec).reduce((a, v) => a + v, 0);
      if (hiddenSum > 0 && all >= K) expect(hiddenSum, JSON.stringify(rec)).toBeGreaterThanOrEqual(K);
      for (const [key, v] of Object.entries(values)) if (v !== null) expect(v === 0 || v >= K).toBe(true);
    }
  });
});
