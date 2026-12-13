import { describe, expect, it } from 'vitest';
import { estimateLabelWidth, xTickIndices } from './charts';

/** Kotak piksel label pada indeks i, mengikuti text-anchor di LineChart (pertama: start, terakhir: end, lain: middle). */
function boxes(idx: number[], n: number, innerW: number, w: number) {
  const step = innerW / (n - 1);
  return idx.map((i) => {
    const x = i * step;
    if (i === n - 1) return [x - w, x] as const;
    if (i === 0) return [x, x + w] as const;
    return [x - w / 2, x + w / 2] as const;
  });
}

describe('xTickIndices (label sumbu X grafik)', () => {
  const w = estimateLabelWidth('30 Nov');

  it('30 hari di 1440 px & 390 px: tidak ada label bertumpuk, pertama & terakhir tampil', () => {
    for (const innerW of [1100, 820, 300, 240]) {
      const idx = xTickIndices(30, innerW, w);
      expect(idx[0]).toBe(0);
      expect(idx[idx.length - 1]).toBe(29);
      const b = boxes(idx, 30, innerW, w);
      for (let k = 1; k < b.length; k++) expect(b[k]![0]).toBeGreaterThanOrEqual(b[k - 1]![1] + 12);
    }
  });

  it('kasus regresi: label sebelum terakhir tidak menempel ke label terakhir; jarak antarlabel merata', () => {
    const idx = xTickIndices(30, 850, w);
    expect(idx).not.toContain(28);
    const gaps = idx.slice(1).map((v, k) => v - idx[k]!);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
  });

  it('data sedikit & ruang lega: semua label tampil; terlalu sempit: hanya label terakhir', () => {
    expect(xTickIndices(5, 800, w)).toEqual([0, 1, 2, 3, 4]);
    expect(xTickIndices(1, 800, w)).toEqual([0]);
    expect(xTickIndices(0, 800, w)).toEqual([]);
    expect(xTickIndices(14, 80, w)).toEqual([13]);
  });

  it('lebar label diperkirakan dari panjang teks', () => {
    expect(estimateLabelWidth('30 Nov')).toBeGreaterThan(estimateLabelWidth('1'));
  });
});

describe('yScale data hitungan', () => {
  it('tanpa garis pecahan untuk data bilangan bulat kecil', async () => {
    const { yScale } = await import('./charts');
    expect(yScale(2, 4, true).ticks).toEqual([0, 1, 2]);
    expect(yScale(2, 4, false).ticks).toContain(0.5);
  });
});

describe('isPartialToday (WIB)', () => {
  it('membandingkan dengan tanggal WIB, bukan zona browser', async () => {
    const { isPartialToday } = await import('./charts');
    const t = Date.parse('2026-12-13T18:00:00Z'); // 14 Des 01:00 WIB
    expect(isPartialToday('2026-12-14', t)).toBe(true);
    expect(isPartialToday('2026-12-14T00:00:00Z', t)).toBe(true);
    expect(isPartialToday('2026-12-13', t)).toBe(false);
  });
});
