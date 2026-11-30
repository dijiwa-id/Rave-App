import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleEvery } from './service.js';

describe('scheduleEvery — interval job dibaca ulang tiap putaran', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('memakai interval terbaru tanpa restart (perubahan pengaturan berlaku pada putaran berikutnya)', () => {
    let every = 3000;
    const fn = vi.fn();
    const cancel = scheduleEvery(() => every, fn);
    vi.advanceTimersByTime(2999);
    expect(fn).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(2);
    every = 10_000; // admin mengubah pengaturan
    vi.advanceTimersByTime(3000); // putaran yang sudah dijadwalkan dengan interval lama
    expect(fn).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(9_999);
    expect(fn).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(4);
    cancel();
    vi.advanceTimersByTime(60_000);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('interval tidak valid / terlalu kecil tidak membuat loop rapat (batas 250 ms)', () => {
    const fn = vi.fn();
    const cancel = scheduleEvery(() => NaN, fn);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(4);
    cancel();
    const fn2 = vi.fn();
    const cancel2 = scheduleEvery(() => {
      throw new Error('pengaturan rusak');
    }, fn2);
    vi.advanceTimersByTime(500);
    expect(fn2).toHaveBeenCalledTimes(2);
    cancel2();
    const fn3 = vi.fn();
    const cancel3 = scheduleEvery(() => 10, fn3);
    vi.advanceTimersByTime(1000);
    expect(fn3).toHaveBeenCalledTimes(4);
    cancel3();
  });
});
