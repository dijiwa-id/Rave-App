import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLimiter, envInt, QueueFullError, type Limiter } from './limiter.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('createLimiter — semafor + antrean terbatas', () => {
  it('tidak pernah melampaui batas konkurensi, FIFO, semua tugas selesai', async () => {
    const l = createLimiter({ concurrency: 2, maxQueue: 10 });
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const releases: (() => void)[] = [];
    const jobs = Array.from({ length: 6 }, (_, i) =>
      l.run(async () => {
        active++;
        peak = Math.max(peak, active);
        order.push(i);
        await new Promise<void>((r) => releases.push(r));
        active--;
        return i;
      }),
    );
    await tick();
    expect(active).toBe(2);
    expect(l.stats()).toEqual({ running: 2, queued: 4 });
    // Selesaikan satu per satu; pemanggil baru di sela serah-terima tidak boleh menyalip batas.
    while (releases.length) {
      releases.shift()!();
      void l.run(async () => {
        active++;
        peak = Math.max(peak, active);
        active--;
      }).catch(() => {});
      await tick();
      await tick();
    }
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(order.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    await tick();
    expect(l.stats()).toEqual({ running: 0, queued: 0 });
  });

  it('antrean penuh → QueueFullError seketika; slot dilepas walau tugas gagal', async () => {
    const l = createLimiter({ concurrency: 1, maxQueue: 1 });
    let release!: () => void;
    const a = l.run(() => new Promise<void>((r) => (release = r)));
    const b = l.run(async () => {
      throw new Error('ffmpeg gagal');
    });
    await expect(l.run(async () => 'c')).rejects.toBeInstanceOf(QueueFullError);
    release();
    await a;
    await expect(b).rejects.toThrow('ffmpeg gagal');
    expect(await l.run(async () => 'd')).toBe('d');
    expect(l.stats()).toEqual({ running: 0, queued: 0 });
  });

  it('envInt: default, jepit batas, abaikan nilai tidak valid', () => {
    vi.stubEnv('X_LIMIT', '');
    expect(envInt('X_LIMIT', 1, 1, 4)).toBe(1);
    vi.stubEnv('X_LIMIT', '9');
    expect(envInt('X_LIMIT', 1, 1, 4)).toBe(4);
    vi.stubEnv('X_LIMIT', '0');
    expect(envInt('X_LIMIT', 1, 1, 4)).toBe(1);
    vi.stubEnv('X_LIMIT', '2.5');
    expect(envInt('X_LIMIT', 1, 1, 4)).toBe(1);
    vi.stubEnv('X_LIMIT', '3');
    expect(envInt('X_LIMIT', 1, 1, 4)).toBe(3);
    vi.unstubAllEnvs();
  });
});

describe('demoArtFile — ffmpeg lewat antrean terbatas', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rave-demo-art-'));
  let demo: typeof import('./demo-art.js');
  let peak = 0;
  let active = 0;
  let calls = 0;
  let FreshQueueFull: typeof QueueFullError;

  beforeAll(async () => {
    // ffmpeg tiruan: tulis berkas keluaran (argumen terakhir) setelah jeda singkat.
    const fake = join(dir, 'fake-ffmpeg.sh');
    writeFileSync(fake, '#!/bin/sh\nfor a; do last="$a"; done\nsleep 0.05\nprintf jpg > "$last"\n');
    chmodSync(fake, 0o755);
    vi.stubEnv('FFMPEG_PATH', fake);
    vi.stubEnv('UPLOAD_DIR', join(dir, 'uploads'));
    vi.resetModules();
    demo = await import('./demo-art.js');
    // Modul segar setelah resetModules → pakai kelas/fabrik dari instance modul yang sama dengan demo-art.
    const fresh = await import('./limiter.js');
    FreshQueueFull = fresh.QueueFullError;
    const inner = fresh.createLimiter({ concurrency: 1, maxQueue: 2 });
    const counting: Limiter = {
      run: (fn) =>
        inner.run(async () => {
          calls++;
          active++;
          peak = Math.max(peak, active);
          try {
            return await fn();
          } finally {
            active--;
          }
        }),
      stats: inner.stats,
    };
    demo._setDemoArtLimiter(counting);
  }, 60_000); // impor pertama di /mnt (WSL) bisa lambat
  afterAll(() => vi.unstubAllEnvs());

  it('lonjakan permintaan: ffmpeg satu per satu, kelebihan antrean → QueueFullError, duplikat digabung', async () => {
    const names = ['rave-a-300x300.jpg', 'rave-b-300x300.jpg', 'rave-c-300x300.jpg', 'rave-d-300x300.jpg'];
    const results = await Promise.allSettled([...names, names[0]!].map((n) => demo.demoArtFile(n)));
    expect(peak).toBe(1);
    expect(calls).toBe(3); // a berjalan, b & c menunggu, d ditolak; a kedua bergabung dengan yang sedang berjalan
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
    expect((results[3] as PromiseRejectedResult).reason).toBeInstanceOf(FreshQueueFull);
    expect((results[3] as PromiseRejectedResult).reason).toBeInstanceOf(demo.QueueFullError); // yang ditangkap route
    for (const r of [results[0], results[1], results[2]]) expect(existsSync((r as PromiseFulfilledResult<string>).value)).toBe(true);
    // Setelah antrean lega, permintaan yang ditolak berhasil.
    const d = await demo.demoArtFile(names[3]!);
    expect(d && existsSync(d)).toBe(true);
  });

  it('nama tidak valid tidak masuk antrean', async () => {
    const before = calls;
    expect(await demo.demoArtFile('../etc-300x300.jpg')).toBeNull();
    expect(await demo.demoArtFile('rave-x-123x456.jpg')).toBeNull();
    expect(calls).toBe(before);
  });
});
