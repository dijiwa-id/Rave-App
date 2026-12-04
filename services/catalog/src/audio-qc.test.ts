// QC master dengan ffmpeg ASLI (dilewati bila ffmpeg tidak tersedia): hi-res palsu, hi-res sungguhan, 24-bit yang sebenarnya 16-bit,
// loudness, dan jaminan "tidak pernah melempar" untuk berkas rusak/hilang.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loudnessGain } from '@rave/domain/audio-qc';
import type { AudioMeta } from '@rave/domain/audio';
import { analyzeMaster, ffmpegPath, probeAudio, purgeStaleParts } from './audio.js';

const FF = ffmpegPath();

describe.skipIf(!FF)('catalog: QC master (ffmpeg asli)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rave-qc-'));
  const f = (n: string) => join(dir, n);
  const run = (args: string[]) => execFileSync(FF!, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  const meta = async (p: string): Promise<AudioMeta> => (await probeAudio(p))!;

  beforeAll(() => {
    // Hi-res SUNGGUHAN: derau putih 96 kHz (energi sampai Nyquist), 24-bit.
    run(['-f', 'lavfi', '-i', 'anoisesrc=d=30:c=white:r=96000:a=0.2:seed=1', '-ac', '2', '-c:a', 'pcm_s24le', f('real96.wav')]);
    // Hi-res PALSU: derau 44,1 kHz di-upsample ke 96 kHz (tidak ada isi di atas 22 kHz), 24-bit.
    run(['-f', 'lavfi', '-i', 'anoisesrc=d=30:c=white:r=44100:a=0.2:seed=2', '-af', 'aresample=96000', '-ac', '2', '-c:a', 'pcm_s24le', f('fake96.wav')]);
    // 24-bit PADDING: sumber 16-bit dibungkus 24-bit.
    run(['-f', 'lavfi', '-i', 'anoisesrc=d=30:c=white:r=44100:a=0.2:seed=3', '-ac', '2', '-sample_fmt', 's16', '-c:a', 'pcm_s16le', f('src16.wav')]);
    run(['-i', f('src16.wav'), '-c:a', 'pcm_s24le', f('padded24.wav')]);
    // Loudness: sinus keras vs pelan.
    run(['-f', 'lavfi', '-i', 'sine=f=440:d=20:r=44100', '-af', 'volume=+12dB', '-ac', '2', '-c:a', 'pcm_s16le', f('loud.wav')]);
    run(['-f', 'lavfi', '-i', 'sine=f=440:d=20:r=44100', '-af', 'volume=-20dB', '-ac', '2', '-c:a', 'pcm_s16le', f('quiet.wav')]);
    writeFileSync(f('rusak.wav'), 'bukan audio');
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('hi-res sungguhan: tidak ditandai, resolusi efektif tidak turun', async () => {
    const m = await meta(f('real96.wav'));
    expect([m.sample_rate, m.bit_depth]).toEqual([96_000, 24]);
    const r = await analyzeMaster(f('real96.wav'), m);
    expect(r.qc.flags).not.toContain('upsampled_rate');
    expect(r.qc.effective_sample_rate).toBeUndefined();
    expect(r.qc.bandwidth_hz).toBeGreaterThan(40_000); // derau lebar: isi sampai Nyquist
  }, 60_000);

  it('hi-res palsu (upsample 44,1→96): ditandai & efektif 44,1 kHz', async () => {
    const m = await meta(f('fake96.wav'));
    const r = await analyzeMaster(f('fake96.wav'), m);
    expect(r.qc.flags).toContain('upsampled_rate');
    // Transisi filter resampler menjulur sampai ±24 kHz → rate efektif CD-class (44,1 atau 48 kHz), jauh di bawah 96.
    expect(r.qc.effective_sample_rate).toBeLessThanOrEqual(48_000);
    expect(r.qc.bandwidth_hz).toBeLessThan(26_500);
  }, 60_000);

  it('24-bit yang sebenarnya 16-bit: padded_bit_depth, efektif 16', async () => {
    const m = await meta(f('padded24.wav'));
    expect(m.bit_depth).toBe(24);
    const r = await analyzeMaster(f('padded24.wav'), m);
    expect(r.qc.flags).toContain('padded_bit_depth');
    expect(r.qc.effective_bit_depth).toBe(16);
    // 24-bit sungguhan (derau 96 kHz) tidak ditandai padding.
    expect((await analyzeMaster(f('real96.wav'), await meta(f('real96.wav')))).qc.flags).not.toContain('padded_bit_depth');
  }, 60_000);

  it('loudness: sinus keras → gain negatif, sinus pelan → gain positif; terukur wajar', async () => {
    const loud = await analyzeMaster(f('loud.wav'), await meta(f('loud.wav')));
    const quiet = await analyzeMaster(f('quiet.wav'), await meta(f('quiet.wav')));
    expect(loud.loudness!.integrated_lufs).toBeGreaterThan(-12);
    expect(loud.loudness!.integrated_lufs).toBeLessThan(-4);
    expect(loudnessGain(loud.loudness!)).toBeLessThan(0);
    expect(quiet.loudness!.integrated_lufs).toBeLessThan(-30);
    expect(loudnessGain(quiet.loudness!)).toBeGreaterThan(0);
    expect(quiet.qc.flags).toContain('too_quiet');
  }, 60_000);

  it('berkas rusak/hilang: tidak melempar, qc tetap ada (tidak dianalisis ulang)', async () => {
    const fake: AudioMeta = { format: 'wav', codec: 'pcm_s16le', lossless: true, sample_rate: 44_100, bit_depth: 16, channels: 2, bitrate_kbps: 0, duration_ms: 1000 };
    for (const p of [f('rusak.wav'), f('tidak-ada.wav')]) {
      const r = await analyzeMaster(p, fake);
      expect(r.loudness).toBeNull();
      expect(r.qc.version).toBe(1);
      expect(r.qc.flags).toContain('analysis_partial');
    }
  }, 60_000);
});

describe('purgeStaleParts', () => {
  it('hanya .part yang lebih tua dari batas; berkas lain & .part baru tidak disentuh', async () => {
    const d = mkdtempSync(join(tmpdir(), 'rave-part-'));
    try {
      const old = join(d, 'a.low.m4a.part');
      writeFileSync(old, 'x');
      writeFileSync(join(d, 'baru.part'), 'x');
      writeFileSync(join(d, 'master.wav'), 'x');
      const t = (Date.now() - 10 * 3600_000) / 1000;
      utimesSync(old, t, t);
      utimesSync(join(d, 'master.wav'), t, t);
      expect(await purgeStaleParts(d, 6 * 3600_000)).toBe(1);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(join(d, 'baru.part'))).toBe(true);
      expect(existsSync(join(d, 'master.wav'))).toBe(true);
      expect(await purgeStaleParts(join(d, 'tidak-ada'), 1)).toBe(0);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
