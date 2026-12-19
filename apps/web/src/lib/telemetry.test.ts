import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTelemetryConfig, createSender, isSampled, playbackFailReason, privacySignalOptOut, reportBoundaryError, reportPlaybackStart, resetTelemetryForTests, routePattern, type TelemetryEvent } from './telemetry';

const ERR = (m: string): TelemetryEvent => ({ t: 'error', source: 'onerror', type: 'Error', message: m, route: '/app' });

describe('isSampled', () => {
  it('0 = tak pernah, 100 = selalu, batas eksklusif', () => {
    expect(isSampled(0, 0)).toBe(false);
    expect(isSampled(100, 0.999)).toBe(true);
    expect(isSampled(10, 0.0999)).toBe(true);
    expect(isSampled(10, 0.1)).toBe(false);
    expect(isSampled(NaN, 0)).toBe(false);
  });
  it('distribusi ≈ persen (seed deterministik)', () => {
    let hit = 0;
    for (let i = 0; i < 10000; i++) if (isSampled(10, i / 10000)) hit++;
    expect(hit).toBe(1000);
  });
});

describe('privasi', () => {
  it('DNT / GPC = opt-out', () => {
    expect(privacySignalOptOut({ doNotTrack: '1' })).toBe(true);
    expect(privacySignalOptOut({ globalPrivacyControl: true })).toBe(true);
    expect(privacySignalOptOut({ doNotTrack: '0' })).toBe(false);
    expect(privacySignalOptOut(undefined)).toBe(false);
  });
  it('routePattern: pola dari router, tanpa nilai parameter', () => {
    expect(routePattern([{ route: {} }, { route: { path: '/app' } }, { route: { path: 'artists/:id' } }])).toBe('/app/artists/:id');
    expect(routePattern([{ route: { path: '/a' } }, { route: { path: '/b/:x/' } }])).toBe('/b/:x/');
    expect(routePattern([])).toBe('/');
  });
  it('playbackFailReason: 4xx bukan kegagalan platform', () => {
    expect(playbackFailReason({ status: 402 })).toBeNull();
    expect(playbackFailReason({ status: 404 })).toBeNull();
    expect(playbackFailReason({ status: 503 })).toBe('server');
    expect(playbackFailReason({ status: 504 })).toBe('timeout');
    expect(playbackFailReason(new TypeError('Failed to fetch'))).toBe('network');
  });
});

describe('createSender', () => {
  it('batas laju: maks N batch/menit, sisanya dibuang', () => {
    let t = 0;
    const sent: TelemetryEvent[][] = [];
    const s = createSender({ transport: (e) => sent.push(e), now: () => t, maxBatchesPerMin: 3, maxErrorsPerMin: 100, maxErrorsPerPage: 100 });
    for (let i = 0; i < 6; i++) s.push(ERR('e' + i)); // error langsung flush
    expect(sent).toHaveLength(3);
    t = 61_000;
    s.push(ERR('lagi'));
    expect(sent).toHaveLength(4);
    s.dispose();
  });
  it('error: dedupe, ≤5/menit, ≤20/halaman', () => {
    const sent: TelemetryEvent[][] = [];
    const s = createSender({ transport: (e) => sent.push(e), now: () => 0, maxBatchesPerMin: 1000 });
    s.push(ERR('sama'));
    s.push(ERR('sama'));
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 20; i++) s.push(ERR('x' + i));
    expect(sent).toHaveLength(5); // cap 5/menit
    s.dispose();
  });
  it('transport yang melempar tidak menjatuhkan aplikasi', () => {
    const s = createSender({ transport: () => { throw new Error('x'); }, now: () => 0 });
    expect(() => s.push(ERR('a'))).not.toThrow();
    s.dispose();
  });
  it('vital dikumpulkan lalu dikirim satu batch saat flush', () => {
    const sent: TelemetryEvent[][] = [];
    const s = createSender({ transport: (e) => sent.push(e) });
    for (const name of ['TTFB', 'LCP', 'CLS'] as const) s.push({ t: 'vital', name, value: 1, route: '/' });
    expect(sent).toHaveLength(0);
    s.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(3);
  });
});

describe('applyTelemetryConfig — saklar & sampling', () => {
  type L = Record<string, ((e: any) => void)[]>;
  let wl: L;
  let dl: L;
  let sent: TelemetryEvent[][];
  const reg = (l: L) => (n: string, f: any) => void (l[n] ??= []).push(f);
  const unreg = (l: L) => (n: string, f: any) => void (l[n] = (l[n] ?? []).filter((x) => x !== f));
  const count = (l: L) => Object.values(l).reduce((a, b) => a + b.length, 0);
  const POs: any[] = [];

  beforeEach(() => {
    wl = {};
    dl = {};
    sent = [];
    POs.length = 0;
    vi.stubGlobal('window', { addEventListener: reg(wl), removeEventListener: unreg(wl) });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: reg(dl), removeEventListener: unreg(dl) });
    vi.stubGlobal(
      'PerformanceObserver',
      class {
        constructor() {
          POs.push(this);
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('performance', { getEntriesByType: () => [{ responseStart: 100 }] });
    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => true) });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null)));
    resetTelemetryForTests();
  });
  afterEach(() => {
    resetTelemetryForTests();
    vi.unstubAllGlobals();
  });
  const deps = (extra = {}) => ({ transport: (e: TelemetryEvent[]) => void sent.push(e), getRoute: () => '/app', optOut: false, ...extra });

  it('MATI: tanpa observer, tanpa listener, tanpa request', () => {
    applyTelemetryConfig({ rum: false, errors: false, samplePercent: 100 }, deps());
    expect(POs).toHaveLength(0);
    expect(count(wl) + count(dl)).toBe(0);
    reportPlaybackStart('ok', 500);
    reportBoundaryError(new Error('x'));
    expect(sent).toHaveLength(0);
    expect((navigator.sendBeacon as any).mock.calls).toHaveLength(0);
    expect((fetch as any).mock.calls).toHaveLength(0);
  });

  it('RUM aktif tetapi muatan halaman tidak terpilih sampling → tanpa observer & tanpa playback', () => {
    applyTelemetryConfig({ rum: true, errors: false, samplePercent: 10 }, deps({ random: () => 0.5 }));
    expect(POs).toHaveLength(0);
    reportPlaybackStart('ok', 500);
    expect(sent).toHaveLength(0);
  });

  it('RUM aktif + terpilih: observer dibuat; playback terkirim; error TIDAK (saklar error mati)', () => {
    applyTelemetryConfig({ rum: true, errors: false, samplePercent: 10 }, deps({ random: () => 0.01 }));
    expect(POs.length).toBeGreaterThan(0);
    expect(wl.error).toBeUndefined(); // pelapor error tidak terpasang
    reportPlaybackStart('ok', 612.4);
    reportPlaybackStart('fail', undefined, 'server');
    reportBoundaryError(new Error('x'));
    (document as any).visibilityState = 'hidden';
    dl.visibilitychange!.forEach((f) => f({}));
    const all = sent.flat();
    expect(all).toEqual([
      { t: 'playback', outcome: 'ok', ms: 612, reason: undefined },
      { t: 'playback', outcome: 'fail', ms: undefined, reason: 'server' },
    ]);
  });

  it('error aktif: window.onerror → terkirim ter-scrub; mematikan saklar melepas listener', () => {
    const stop = applyTelemetryConfig({ rum: false, errors: true, samplePercent: 0 }, deps({ release: '0.5.0' }));
    expect(wl.error).toHaveLength(1);
    wl.error![0]!({ error: new TypeError('gagal budi@contoh.id'), message: 'x' });
    expect(sent.flat()).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('budi@contoh.id');
    applyTelemetryConfig({ rum: false, errors: false, samplePercent: 0 }, deps());
    expect(count(wl) + count(dl)).toBe(0);
    expect(typeof stop).toBe('function');
  });

  it('DNT/GPC: tetap mati walau server menyalakan', () => {
    applyTelemetryConfig({ rum: true, errors: true, samplePercent: 100 }, deps({ optOut: true }));
    expect(POs).toHaveLength(0);
    expect(count(wl) + count(dl)).toBe(0);
  });
});
