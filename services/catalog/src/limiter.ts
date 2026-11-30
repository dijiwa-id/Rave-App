/**
 * Antrean konkurensi terbatas untuk kerja berat per proses (mis. ffmpeg): paling banyak `concurrency` tugas
 * berjalan, sisanya menunggu FIFO hingga `maxQueue`. Antrean penuh → `QueueFullError` seketika (pemanggil
 * membalas 503 + Retry-After) alih-alih menumpuk proses/memori tanpa batas di VPS kecil.
 */
export class QueueFullError extends Error {
  constructor() {
    super('antrean penuh');
    this.name = 'QueueFullError';
  }
}

export interface Limiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Tugas yang sedang berjalan / menunggu (untuk log & tes). */
  stats(): { running: number; queued: number };
}

export function createLimiter(opts: { concurrency: number; maxQueue: number }): Limiter {
  const concurrency = Math.max(1, Math.floor(opts.concurrency) || 1);
  const maxQueue = Math.max(0, Math.floor(opts.maxQueue) || 0);
  let running = 0;
  const queue: (() => void)[] = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (running >= concurrency) {
        if (queue.length >= maxQueue) throw new QueueFullError();
        // Slot diserahkan langsung oleh tugas yang selesai (running tidak turun) → tidak ada celah bagi
        // pemanggil baru untuk menyalip dan melampaui batas.
        await new Promise<void>((r) => queue.push(r));
      } else running++;
      try {
        return await fn();
      } finally {
        const next = queue.shift();
        if (next) next();
        else running--;
      }
    },
    stats: () => ({ running, queued: queue.length }),
  };
}

/** Bilangan bulat dari env dengan batas; nilai kosong/tidak valid → default. */
export function envInt(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  const v = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : def;
}
