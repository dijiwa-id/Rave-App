// Proses ffmpeg latar: prioritas CPU rendah (nice) (audit audio 2026-12-21, P1-5).
import { spawn } from 'node:child_process';
import { getPriority } from 'node:os';
import { describe, expect, it } from 'vitest';
import { ffmpegNice, lowerPriority } from './audio.js';

describe('prioritas rendah ffmpeg latar', () => {
  it('FFMPEG_NICE: bawaan 10, dibatasi 0–19, nilai rusak → bawaan', () => {
    expect(ffmpegNice({})).toBe(10);
    expect(ffmpegNice({ FFMPEG_NICE: '0' })).toBe(0);
    expect(ffmpegNice({ FFMPEG_NICE: '40' })).toBe(19);
    expect(ffmpegNice({ FFMPEG_NICE: '-5' })).toBe(0);
    expect(ffmpegNice({ FFMPEG_NICE: 'abc' })).toBe(10);
  });

  it('menurunkan prioritas proses anak; gagal/tidak relevan → false tanpa melempar', async () => {
    expect(lowerPriority(undefined)).toBe(false);
    expect(lowerPriority(12345, 0)).toBe(false);
    expect(lowerPriority(2 ** 22 + 7, 10)).toBe(false); // PID tidak ada
    const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 3000)'], { stdio: 'ignore' });
    try {
      const ok = lowerPriority(p.pid, 10);
      if (process.platform !== 'win32') {
        expect(ok).toBe(true);
        expect(getPriority(p.pid!)).toBe(10);
      }
    } finally {
      p.kill('SIGKILL');
    }
  });
});
