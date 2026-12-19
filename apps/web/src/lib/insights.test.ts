import { describe, expect, it } from 'vitest';
import {
  boundsOf, cityLabel, cityRows, definitionFor, fillPercent, gradientCss, heatIntensity, heatMax, heatRadius, kpiKind, kpiText, legendStops, maskedCount, rateText, splitCells, toHeatData, toPoints, validHeat,
  type KpiDefinition,
} from './insights';

const P = (lat: number, lng: number, weight: number, label = 'x') => ({ lat, lng, weight, label });

describe('maskedCount', () => {
  it('null (di bawah k) tampil "<10"', () => expect(maskedCount(null, String)).toBe('<10'));
  it('angka diformat; nol tetap angka', () => {
    expect(maskedCount(1234, (n) => `#${n}`)).toBe('#1234');
    expect(maskedCount(0, String)).toBe('0');
  });
  it('k kustom & undefined', () => {
    expect(maskedCount(null, String, 5)).toBe('<5');
    expect(maskedCount(undefined, String)).toBe('—');
  });
});

describe('fillPercent / rateText', () => {
  it('fill_rate 0..1 → persen; null tetap null', () => {
    expect(fillPercent(0.624)).toBe(62);
    expect(fillPercent(1.4)).toBe(100);
    expect(fillPercent(null)).toBeNull();
    expect(fillPercent(NaN)).toBeNull();
  });
  it('rate null → —', () => {
    expect(rateText(null)).toBe('—');
    expect(rateText(62.5)).toBe('62.5%');
  });
});

describe('KPI', () => {
  it('uang vs hitungan, null → "—" (bukan 0)', () => {
    expect(kpiKind('ticket_gmv_net')).toBe('money');
    expect(kpiKind('dau')).toBe('count');
    expect(kpiText('ticket_gmv_net', 1500000, (n) => `Rp${n}`, String)).toBe('Rp1500000');
    expect(kpiText('dau', null, (n) => `Rp${n}`, String)).toBe('—');
    expect(kpiText('dau', 0, (n) => `Rp${n}`, String)).toBe('0');
  });
  it('definisi dau/wau/mau berbagi satu entri', () => {
    const defs: Record<string, KpiDefinition> = { dau_wau_mau: { label: 'ACTUAL', formula: 'f' }, ticket_gmv_net: { label: 'ACTUAL', formula: 'g' } };
    expect(definitionFor(defs, 'wau')?.formula).toBe('f');
    expect(definitionFor(defs, 'ticket_gmv_net')?.formula).toBe('g');
    expect(definitionFor(defs, 'users_total')).toBeUndefined();
    expect(definitionFor(undefined, 'dau')).toBeUndefined();
  });
});

describe('heatmap', () => {
  it('validHeat membuang titik rusak (NaN, di luar kawasan, bobot ≤ 0) dan menerima null', () => {
    const ok = P(-6.2, 106.8, 40);
    expect(validHeat([ok, P(NaN, 1, 5), P(-6, 106, 0), P(60, 106, 5), P(-6, 106, -3)])).toEqual([ok]);
    expect(validHeat(null)).toEqual([]);
  });
  it('intensitas: akar kuadrat, lantai 0.12, maks 1, nol bila tak valid', () => {
    expect(heatIntensity(100, 100)).toBe(1);
    expect(heatIntensity(25, 100)).toBeCloseTo(0.5);
    expect(heatIntensity(10, 10000)).toBe(0.12);
    expect(heatIntensity(0, 100)).toBe(0);
    expect(heatIntensity(5, 0)).toBe(0);
  });
  it('toHeatData memetakan [lat,lng,intensitas] relatif terhadap bobot terbesar', () => {
    const pts = [P(-6.2, 106.8, 100), P(-7.2, 112.7, 25)];
    expect(heatMax(pts)).toBe(100);
    expect(toHeatData(pts)).toEqual([[-6.2, 106.8, 1], [-7.2, 112.7, 0.5]]);
    expect(toHeatData([])).toEqual([]);
  });
  it('radius dibatasi 24–70', () => {
    expect(heatRadius(0)).toBe(24);
    expect(heatRadius(4)).toBe(31);
    expect(heatRadius(99)).toBe(70);
  });
  it('boundsOf & legendStops', () => {
    expect(boundsOf([])).toBeNull();
    expect(boundsOf([P(-6, 106, 1), P(-8, 112, 1)], 1)).toEqual([[-9, 105], [-5, 113]]);
    expect(legendStops([])).toBeNull();
    expect(legendStops([P(0, 100, 10), P(0, 101, 1000)])).toEqual({ min: 10, mid: 100, max: 1000 });
  });
  it('gradientCss mengurutkan stop numerik', () => {
    expect(gradientCss({ 1: '#f00', 0.25: '#00f' })).toBe('linear-gradient(90deg, #00f 25%, #f00 100%)');
  });
});

describe('tabel & sel', () => {
  it('cityRows: urut menurun, baris sisa hanya bila ada / null', () => {
    const cities = [{ key: 'a', label: 'A', count: 12 }, { key: 'b', label: 'B', count: 40 }];
    expect(cityRows(cities, 0, 0).map((r) => r.key)).toEqual(['b', 'a']);
    const r = cityRows(cities, null, 15);
    expect(r.map((x) => [x.kind, x.count])).toEqual([['city', 40], ['city', 12], ['other', null], ['unknown', 15]]);
  });
  it('splitCells memisahkan sel tersembunyi (null) dari yang berangka', () => {
    expect(splitCells([{ key: '18-24', count: 30 }, { key: '55+', count: null }])).toEqual({ shown: [{ key: '18-24', count: 30 }], hidden: ['55+'] });
  });
  it('cityLabel & toPoints', () => {
    expect(cityLabel('kota bandung')).toBe('Kota Bandung');
    expect(toPoints([{ date: '2026-12-01', value: 3 }, { date: '2026-12-02', value: NaN }])).toEqual([{ x: '2026-12-01', y: 3 }]);
    expect(toPoints(null)).toEqual([]);
  });
});
