import { describe, expect, it } from 'vitest';
import { analyzeBandwidth, AvgSpectrum, effectiveSampleRate, estimateKbps, gbFor, loudnessGain, paddedBitDepth, parseEbur128, qcVerdict, renditionGains } from './audio-qc.js';
import { losslessTarget, masterReusableAsLossless, type AudioMeta } from './audio.js';

const SUMMARY = `
[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -9.8 LUFS
    Threshold: -20.2 LUFS

  Loudness range:
    LRA:         6.4 LU
    LRA low:   -13.9 LUFS

  True peak:
    Peak:        0.7 dBFS
`;

describe('renditionGains', () => {
  it('membatasi penguatan dengan puncak rendisi masing-masing; puncak efektif tidak pernah > batas', () => {
    const r = (tp?: number | null) => ({ url: 'x', codec_label: 'x', ...(tp === undefined ? {} : { true_peak_dbtp: tp }) });
    const peaks = { low: -2.4, normal: -5.5, high: -6 };
    const g = renditionGains({ integrated_lufs: -20, true_peak_dbtp: -6 }, { low: r(peaks.low), normal: r(peaks.normal), high: r(peaks.high) }, -14, -1);
    expect(g).toEqual({ low: 1.4, normal: 4.5, high: 5 });
    for (const q of ['low', 'normal', 'high'] as const) expect(peaks[q] + g[q]!).toBeLessThanOrEqual(-1);
    // null = gagal diukur → tanpa penguatan; belum diukur → puncak master.
    expect(renditionGains({ integrated_lufs: -20, true_peak_dbtp: -6 }, { low: r(null), normal: r() }, -14, -1)).toEqual({ low: 0, normal: 5 });
    // Pelemahan lagu keras tidak berubah.
    expect(renditionGains({ integrated_lufs: -9, true_peak_dbtp: 0 }, { low: r(3) }, -14, -1)).toEqual({ low: -5 });
  });
});

describe('parseEbur128 & loudnessGain', () => {
  it('membaca ringkasan akhir', () => {
    expect(parseEbur128(SUMMARY)).toEqual({ integrated_lufs: -9.8, lra: 6.4, true_peak_dbtp: 0.7 });
  });
  it('senyap / tidak lengkap → null', () => {
    expect(parseEbur128('I:   -inf LUFS\n Peak: -inf dBFS')).toBeNull();
    expect(parseEbur128('tidak ada ringkasan')).toBeNull();
  });
  it('lagu keras dilemahkan ke target; lagu pelan hanya dikuatkan selama true peak aman', () => {
    expect(loudnessGain({ integrated_lufs: -9.8, true_peak_dbtp: 0.7 })).toBe(-4.2);
    // −20 LUFS butuh +6 tetapi puncak −3 dBTP hanya boleh naik 2 dB (batas −1 dBTP).
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -3 })).toBe(2);
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -12 })).toBe(6);
    expect(loudnessGain({ integrated_lufs: -50, true_peak_dbtp: -30 }, -14, -1, -24, 6)).toBe(6);
    expect(loudnessGain({ integrated_lufs: Number.NaN, true_peak_dbtp: 0 })).toBe(0);
    expect(loudnessGain({ integrated_lufs: 0, true_peak_dbtp: 0 })).toBe(-14);
  });
  it('batas boost aman: true peak tak diketahui → tanpa penguatan, pelemahan tetap', () => {
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: Number.NaN })).toBe(0);
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: undefined as unknown as number })).toBe(0);
    expect(loudnessGain({ integrated_lufs: -8, true_peak_dbtp: Number.NaN })).toBe(-6);
    // Lagu pelan dengan puncak sudah di atas batas → dilemahkan hingga puncak tepat −1 dBTP (tidak pernah dikuatkan).
    expect(loudnessGain({ integrated_lufs: -16, true_peak_dbtp: -0.5 })).toBe(-0.5);
  });
  it('true peak rendisi (bila ada) ikut membatasi penguatan; tidak pernah melonggarkan', () => {
    // Master −20 LUFS / −6 dBTP boleh +5 dB; rendisi AAC 64 dengan puncak −3 dBTP hanya +2 dB.
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -6 })).toBe(5);
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -6 }, -14, -1, -24, 6, -3)).toBe(2);
    // Rendisi lebih rendah dari master → batas master tetap berlaku.
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -6 }, -14, -1, -24, 6, -9)).toBe(5);
    // null = belum diukur → batas master.
    expect(loudnessGain({ integrated_lufs: -20, true_peak_dbtp: -6 }, -14, -1, -24, 6, null)).toBe(5);
    // Pelemahan lagu keras tidak dipengaruhi true peak rendisi.
    expect(loudnessGain({ integrated_lufs: -9, true_peak_dbtp: -0.2 }, -14, -1, -24, 6, 2.5)).toBe(-5);
    // Nilai dari JSONB berupa string tetap terbaca.
    expect(loudnessGain({ integrated_lufs: '-20' as unknown as number, true_peak_dbtp: '-3' as unknown as number })).toBe(2);
  });
});

/** Spektrum sintetis: datar sampai `cutoffHz`, lalu turun curam ke lantai derau. */
function synth(sampleRate: number, cutoffHz: number, floorDb = -110, levelDb = -40, bins = 2049) {
  const out = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    const f = (k * sampleRate) / 2 / (bins - 1);
    out[k] = f <= cutoffHz ? levelDb - (f / 20000) * 25 : floorDb;
  }
  return out;
}

describe('analyzeBandwidth & qcVerdict', () => {
  it('master 96 kHz yang sebenarnya CD (potong ±22 kHz) → upsampled_rate, efektif 44,1 kHz', () => {
    const bw = analyzeBandwidth(synth(96_000, 21_500), 96_000)!;
    expect(bw.bandwidth_hz).toBeGreaterThan(20_500);
    expect(bw.bandwidth_hz).toBeLessThan(22_500);
    const q = qcVerdict({ sampleRate: 96_000, bitDepth: 24, lossless: true, bandwidth: bw, analyzedS: 60 });
    expect(q.flags).toContain('upsampled_rate');
    expect(q.effective_sample_rate).toBe(44_100);
  });
  it('master 96 kHz dengan energi di atas 30 kHz → tidak ditandai', () => {
    const bw = analyzeBandwidth(synth(96_000, 40_000), 96_000)!;
    const q = qcVerdict({ sampleRate: 96_000, bitDepth: 24, lossless: true, bandwidth: bw, analyzedS: 60 });
    expect(q.flags).not.toContain('upsampled_rate');
    expect(q.effective_sample_rate).toBeUndefined();
  });
  it('FLAC 44,1 kHz dengan brick-wall 16 kHz → lossy_origin_suspect; potong landai 20 kHz tidak', () => {
    const bw = analyzeBandwidth(synth(44_100, 16_000), 44_100)!;
    expect(qcVerdict({ sampleRate: 44_100, bitDepth: 16, lossless: true, bandwidth: bw, analyzedS: 60 }).flags).toContain('lossy_origin_suspect');
    const gentle = analyzeBandwidth(synth(44_100, 22_000), 44_100)!;
    expect(qcVerdict({ sampleRate: 44_100, bitDepth: 16, lossless: true, bandwidth: gentle, analyzedS: 60 }).flags).not.toContain('lossy_origin_suspect');
  });
  it('master lossy tidak pernah ditandai upsample/lossy-origin (memang lossy)', () => {
    const bw = analyzeBandwidth(synth(44_100, 16_000), 44_100)!;
    expect(qcVerdict({ sampleRate: 44_100, bitDepth: 0, lossless: false, bandwidth: bw, analyzedS: 60 }).flags).toEqual([]);
  });
  it('true peak melewati 0 dBTP & terlalu pelan ditandai', () => {
    expect(qcVerdict({ sampleRate: 44_100, bitDepth: 16, lossless: true, loudness: { integrated_lufs: -9, lra: 3, true_peak_dbtp: 1.4 }, analyzedS: 10 }).flags).toContain('true_peak_over');
    expect(qcVerdict({ sampleRate: 44_100, bitDepth: 16, lossless: true, loudness: { integrated_lufs: -40, lra: 3, true_peak_dbtp: -20 }, analyzedS: 10 }).flags).toContain('too_quiet');
  });
  it('sinyal senyap / terlalu pendek → tidak dapat dinilai (null), bukan tuduhan', () => {
    expect(analyzeBandwidth(new Float64Array(2049).fill(-120), 44_100)).toBeNull();
    expect(analyzeBandwidth(new Float64Array(10), 44_100)).toBeNull();
  });
  it('effectiveSampleRate memilih rate standar terkecil yang menampung bandwidth', () => {
    expect(effectiveSampleRate(21_000, 96_000)).toBe(44_100);
    expect(effectiveSampleRate(25_000, 96_000)).toBe(48_000);
    expect(effectiveSampleRate(23_000, 96_000)).toBe(44_100);
    expect(effectiveSampleRate(35_000, 96_000)).toBe(88_200);
    expect(effectiveSampleRate(47_000, 96_000)).toBe(96_000);
    expect(effectiveSampleRate(21_000, 44_100)).toBe(44_100);
  });
});

describe('paddedBitDepth', () => {
  const make = (fn: (i: number) => number) => Int32Array.from({ length: 8192 }, (_, i) => fn(i));
  it('24-bit sungguhan (byte rendah aktif) tetap 24', () => {
    const s = make((i) => ((Math.sin(i / 7) * 2 ** 22) | 0) << 8 | ((i * 37) & 0xff00));
    expect(paddedBitDepth(s, 24).effective).toBe(24);
  });
  it('16-bit yang diperlebar ke 24 → efektif 16', () => {
    const s = make((i) => ((Math.sin(i / 7) * 2 ** 14) | 0) << 16);
    expect(paddedBitDepth(s, 24).effective).toBe(16);
  });
  it('klaim 16-bit atau sampel terlalu sedikit → tidak diubah', () => {
    expect(paddedBitDepth(make(() => 1 << 16), 16).effective).toBe(16);
    expect(paddedBitDepth(new Int32Array(100), 24).effective).toBe(24);
  });
});

describe('AvgSpectrum (sinus 1 kHz @ 44,1 kHz)', () => {
  it('puncak di bin 1 kHz dan bandwidth terukur dari derau', () => {
    const a = new AvgSpectrum(4096);
    const pcm = new Float32Array(44_100 * 3);
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 44_100) + 0.0005 * (Math.random() - 0.5);
    a.push(pcm);
    const r = a.result()!;
    const peak = r.indexOf(Math.max(...r));
    expect(Math.abs((peak * 44_100) / 4096 - 1000)).toBeLessThan(30);
    expect(a.frames).toBeGreaterThan(20);
  });
});

describe('estimasi egress', () => {
  it('kbps per kualitas & label FLAC; GB sesuai rumus', () => {
    expect(estimateKbps('normal', 'AAC 160')).toBe(160);
    expect(estimateKbps('lossless', 'FLAC 16/44.1')).toBe(Math.round(16 * 44.1 * 2 * 0.6));
    expect(estimateKbps('lossless', 'FLAC 24/96')).toBeGreaterThan(2500);
    expect(gbFor(3600_000, 160)).toBeCloseTo(0.072, 3);
  });
});

describe('resolusi efektif memengaruhi rendisi lossless', () => {
  const fake: AudioMeta = { format: 'flac', codec: 'flac', lossless: true, sample_rate: 96_000, bit_depth: 24, channels: 2, bitrate_kbps: 0, duration_ms: 1, effective_sample_rate: 44_100, effective_bit_depth: 16 };
  const real: AudioMeta = { ...fake, effective_sample_rate: undefined, effective_bit_depth: undefined };
  it('target = batas kebijakan ∩ resolusi efektif', () => {
    expect(losslessTarget(fake, '24_96')).toEqual({ bit_depth: 16, sample_rate: 44_100 });
    expect(losslessTarget(real, '24_96')).toEqual({ bit_depth: 24, sample_rate: 96_000 });
    expect(losslessTarget(real, '16_44')).toEqual({ bit_depth: 16, sample_rate: 44_100 });
  });
  it('master hi-res palsu tidak dipakai ulang (dibuat versi 16/44,1); master sungguhan di dalam batas dipakai ulang', () => {
    expect(masterReusableAsLossless(fake, '24_96')).toBe(false);
    expect(masterReusableAsLossless(real, '24_96')).toBe(true);
    expect(masterReusableAsLossless(real, '16_44')).toBe(false);
  });
});
