import { describe, expect, it } from 'vitest';
import { clsValue, inpValue, observeWebVitals, type VitalsEnv } from './webVitals';

describe('clsValue (jendela sesi)', () => {
  it('menjumlah geseran berdekatan, mengabaikan yang dipicu input, mengambil jendela terbesar', () => {
    expect(clsValue([])).toBe(0);
    expect(
      clsValue([
        { value: 0.05, startTime: 100, hadRecentInput: false },
        { value: 0.05, startTime: 600, hadRecentInput: false }, // sesi 1 = 0.10
        { value: 0.9, startTime: 650, hadRecentInput: true }, // diabaikan
        { value: 0.02, startTime: 5000, hadRecentInput: false }, // sesi 2 baru (celah > 1 dtk)
      ]),
    ).toBeCloseTo(0.1);
  });
  it('jendela dibatasi 5 dtk', () => {
    const shifts = Array.from({ length: 12 }, (_, i) => ({ value: 0.01, startTime: i * 900, hadRecentInput: false }));
    expect(clsValue(shifts)).toBeLessThan(0.12);
    expect(clsValue(shifts)).toBeGreaterThan(0.05);
  });
});

describe('inpValue', () => {
  it('terlama untuk <50 interaksi; mengabaikan 1 outlier per 50', () => {
    expect(inpValue([])).toBe(0);
    expect(inpValue([100, 300, 200])).toBe(300);
    const d = Array.from({ length: 100 }, (_, i) => 100 + i); // 100..199
    expect(inpValue(d)).toBe(197); // 2 outlier teratas dibuang → terlama ke-3
  });
});

/** PerformanceObserver palsu yang bisa diisi entri. */
function fakeEnv() {
  const observers: { type: string; cb: (l: { getEntries: () => any[] }) => void; opts: any; disconnected: boolean }[] = [];
  class FakePO {
    rec: (typeof observers)[number] | undefined;
    constructor(private cb: any) {}
    observe(opts: any) {
      if (opts.type === 'unsupported') throw new Error('x');
      this.rec = { type: opts.type, cb: this.cb, opts, disconnected: false };
      observers.push(this.rec);
    }
    disconnect() {
      if (this.rec) this.rec.disconnected = true;
    }
  }
  const docL: Record<string, () => void> = {};
  const winL: Record<string, () => void> = {};
  const doc = { visibilityState: 'visible' as string, addEventListener: (n: string, f: () => void) => (docL[n] = f), removeEventListener: (n: string) => delete docL[n] };
  const win = { addEventListener: (n: string, f: () => void) => (winL[n] = f), removeEventListener: (n: string) => delete winL[n] };
  const env = { PerformanceObserver: FakePO as any, performance: { getEntriesByType: () => [{ responseStart: 180 }] }, document: doc, window: win } as unknown as VitalsEnv;
  const feed = (type: string, entries: any[]) => observers.filter((o) => o.type === type).forEach((o) => o.cb({ getEntries: () => entries }));
  return { env, observers, feed, hide: () => ((doc.visibilityState = 'hidden'), docL.visibilitychange?.()), docL, winL, pagehide: () => winL.pagehide?.() };
}

describe('observeWebVitals', () => {
  it('melaporkan TTFB/LCP/CLS/INP sekali saat halaman disembunyikan, lalu melepas observer', () => {
    const f = fakeEnv();
    const got: [string, number][] = [];
    observeWebVitals((n, v) => got.push([n, v]), f.env);
    f.feed('largest-contentful-paint', [{ startTime: 900 }, { startTime: 1700 }]);
    f.feed('layout-shift', [{ value: 0.04, startTime: 200, hadRecentInput: false }]);
    f.feed('event', [{ interactionId: 1, duration: 120 }, { interactionId: 1, duration: 250 }, { interactionId: 0, duration: 900 }]);
    expect(got).toEqual([]); // belum final
    f.hide();
    expect(got).toEqual([['TTFB', 180], ['LCP', 1700], ['CLS', 0.04], ['INP', 250]]);
    f.hide();
    f.pagehide();
    expect(got).toHaveLength(4); // sekali saja
    expect(f.observers.every((o) => o.disconnected)).toBe(true);
    expect(Object.keys(f.docL)).toHaveLength(0);
  });
  it('INP tidak dilaporkan bila tak ada interaksi; tipe tak didukung tidak melempar', () => {
    const f = fakeEnv();
    const got: string[] = [];
    observeWebVitals((n) => got.push(n), f.env);
    f.pagehide();
    expect(got).toEqual(['TTFB', 'CLS']);
  });
  it('stop() sebelum final = tidak ada laporan; lingkungan tanpa PerformanceObserver = no-op', () => {
    const f = fakeEnv();
    const got: string[] = [];
    const stop = observeWebVitals((n) => got.push(n), f.env);
    stop();
    f.hide();
    expect(got).toEqual([]);
    expect(() => observeWebVitals(() => {}, {})()).not.toThrow();
  });
});
