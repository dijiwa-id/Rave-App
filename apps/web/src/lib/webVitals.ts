/**
 * Web-vitals tanpa dependensi (PerformanceObserver langsung): LCP, INP, CLS, TTFB.
 * Observer baru dibuat saat `observeWebVitals` dipanggil — pemanggil (telemetry.ts) hanya memanggilnya bila saklar RUM
 * aktif DAN muatan halaman ini terpilih sampling. Nilai dilaporkan SEKALI per muatan halaman, saat halaman pertama kali
 * disembunyikan/ditutup (pola web-vitals resmi: LCP/CLS/INP baru final saat itu).
 */
export type VitalName = 'LCP' | 'INP' | 'CLS' | 'TTFB';
export type VitalReport = (name: VitalName, value: number) => void;

interface LayoutShift {
  value: number;
  startTime: number;
  hadRecentInput: boolean;
}

/** CLS = jendela sesi terbesar (celah < 1 dtk antar-geseran, maks 5 dtk), geseran akibat input pengguna diabaikan. */
export function clsValue(shifts: LayoutShift[]): number {
  let max = 0;
  let cur = 0;
  let first = 0;
  let last = 0;
  for (const s of shifts) {
    if (s.hadRecentInput) continue;
    if (cur > 0 && s.startTime - last < 1000 && s.startTime - first < 5000) cur += s.value;
    else {
      cur = s.value;
      first = s.startTime;
    }
    last = s.startTime;
    max = Math.max(max, cur);
  }
  return max;
}

/** INP = interaksi terlama, mengabaikan 1 outlier per 50 interaksi (persentil ~98). */
export function inpValue(durations: number[]): number {
  if (!durations.length) return 0;
  const sorted = [...durations].sort((a, b) => b - a);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length / 50))]!;
}

export interface VitalsEnv {
  PerformanceObserver?: typeof PerformanceObserver;
  performance?: Pick<Performance, 'getEntriesByType'>;
  document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
}

const defaultEnv = (): VitalsEnv => ({
  PerformanceObserver: typeof PerformanceObserver === 'undefined' ? undefined : PerformanceObserver,
  performance: typeof performance === 'undefined' ? undefined : performance,
  document: typeof document === 'undefined' ? undefined : document,
  window: typeof window === 'undefined' ? undefined : window,
});

/** Mulai mengamati; mengembalikan fungsi berhenti (putuskan observer + listener). Tidak melempar di browser lama. */
export function observeWebVitals(report: VitalReport, env: VitalsEnv = defaultEnv()): () => void {
  const { PerformanceObserver: PO, performance: perf, document: doc, window: win } = env;
  if (!PO || !doc || !win) return () => {};
  let lcp = 0;
  const shifts: LayoutShift[] = [];
  const interactions = new Map<number, number>();
  const observers: PerformanceObserver[] = [];

  const watch = (type: string, onEntries: (entries: any[]) => void, extra: Record<string, unknown> = {}) => {
    try {
      const po = new PO((list) => onEntries(list.getEntries() as any[]));
      po.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
      observers.push(po);
    } catch {
      /* tipe entri tidak didukung browser ini */
    }
  };
  watch('largest-contentful-paint', (es) => {
    const last = es[es.length - 1];
    if (last) lcp = last.startTime;
  });
  watch('layout-shift', (es) => shifts.push(...es.map((e) => ({ value: e.value, startTime: e.startTime, hadRecentInput: !!e.hadRecentInput }))));
  watch(
    'event',
    (es) => {
      for (const e of es) if (e.interactionId > 0) interactions.set(e.interactionId, Math.max(interactions.get(e.interactionId) ?? 0, e.duration));
    },
    { durationThreshold: 40 },
  );

  let done = false;
  const finalize = () => {
    if (done) return;
    done = true;
    stop();
    const nav = perf?.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
    if (nav && nav.responseStart > 0) report('TTFB', nav.responseStart);
    if (lcp > 0) report('LCP', lcp);
    report('CLS', clsValue(shifts));
    if (interactions.size) report('INP', inpValue([...interactions.values()]));
  };
  const onVis = () => doc.visibilityState === 'hidden' && finalize();
  doc.addEventListener('visibilitychange', onVis);
  win.addEventListener('pagehide', finalize);

  function stop() {
    for (const o of observers) o.disconnect();
    observers.length = 0;
    doc!.removeEventListener('visibilitychange', onVis);
    win!.removeEventListener('pagehide', finalize);
  }
  return stop;
}
