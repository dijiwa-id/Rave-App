// QC teknis master audio (murni, tanpa I/O): loudness (EBU R128 / ITU-R BS.1770), bandwidth efektif & jejak upsampling/lossy,
// bit-depth efektif, dan estimasi egress per kualitas. Pengukuran mentah (ffmpeg) dilakukan catalog; keputusan ada di sini
// agar bisa diuji unit. Tujuan ekonomi: tidak menyimpan/mengirim resolusi "palsu" (hi-res yang sebenarnya CD, atau lossy yang
// dibungkus FLAC) dan menormalkan kenyaringan tanpa mengubah sampel.
import type { RenditionQuality, Renditions } from './audio.js';
import { fft } from './spectrum.js';

export const QC_VERSION = 1;

// ───────────────────────── Loudness ─────────────────────────
export interface LoudnessMeasure {
  /** Integrated loudness (LUFS). */
  integrated_lufs: number;
  /** Loudness range (LU). */
  lra: number;
  /** Maximum true peak (dBTP). */
  true_peak_dbtp: number;
}

const num = (s: string | undefined): number | null => {
  if (s == null) return null;
  if (/-?inf/i.test(s)) return -Infinity;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/** Ringkasan akhir filter ffmpeg `ebur128=peak=true` (stderr). null bila tidak lengkap / senyap. */
export function parseEbur128(stderr: string): LoudnessMeasure | null {
  // Ambil kemunculan TERAKHIR (ringkasan), bukan baris per-frame.
  const last = (re: RegExp) => {
    let m: RegExpExecArray | null;
    let v: string | undefined;
    const g = new RegExp(re.source, 'g');
    while ((m = g.exec(stderr))) v = m[1];
    return v;
  };
  const i = num(last(/\bI:\s+(-?\d+(?:\.\d+)?|-?inf)\s+LUFS/));
  const lra = num(last(/\bLRA:\s+(-?\d+(?:\.\d+)?)\s+LU\b/));
  const tp = num(last(/\bPeak:\s+(-?\d+(?:\.\d+)?|-?inf)\s+dBFS/));
  if (i == null || !Number.isFinite(i) || tp == null) return null;
  return { integrated_lufs: i, lra: lra ?? 0, true_peak_dbtp: tp };
}

/**
 * Gain koreksi (dB) agar lagu mencapai `targetLufs`, TANPA mengubah sampel (diterapkan klien seperti ReplayGain).
 * Pelemahan dibatasi `maxCut`; penguatan hanya sejauh true peak tidak melewati `tpLimit` dan maksimal `maxBoost`.
 *
 * Batas penguatan memakai true peak TERTINGGI yang diketahui: master dan, bila diberikan, rendisi yang diputar
 * (`renditionTpDbtp`) — encode lossy bisa menaikkan puncak beberapa dB di atas master (audit 2026-12-21: AAC 64 +3,6 dB).
 * Aman secara bawaan: true peak tidak diketahui/tidak valid → tidak ada penguatan (pelemahan tetap berlaku). Bila true peak
 * sudah di atas `tpLimit`, lagu yang "perlu dikuatkan" justru dilemahkan sampai puncaknya tepat di `tpLimit`.
 */
export function loudnessGain(
  m: Pick<LoudnessMeasure, 'integrated_lufs' | 'true_peak_dbtp'>,
  targetLufs = -14,
  tpLimit = -1,
  maxCut = -24,
  maxBoost = 6,
  renditionTpDbtp?: number | null,
): number {
  const lufs = Number(m.integrated_lufs);
  if (!Number.isFinite(lufs) || !Number.isFinite(targetLufs)) return 0;
  const peaks = [m.true_peak_dbtp, renditionTpDbtp].filter((v) => v != null).map(Number);
  const tp = peaks.length && peaks.every(Number.isFinite) ? Math.max(...peaks) : null;
  const limit = Number.isFinite(tpLimit) ? tpLimit : -1;
  let g = targetLufs - lufs;
  if (g > 0) g = tp == null ? 0 : Math.min(g, maxBoost, limit - tp);
  g = Math.max(maxCut, g);
  return Math.round(g * 100) / 100 || 0;
}

/** Gain per rendisi: penguatan dibatasi true peak rendisi itu sendiri. Terukur gagal (null) → tanpa penguatan; belum diukur → puncak master. */
export function renditionGains(
  m: Pick<LoudnessMeasure, 'integrated_lufs' | 'true_peak_dbtp'>,
  renditions: Renditions,
  targetLufs?: number,
  tpLimit?: number,
): Partial<Record<RenditionQuality, number>> {
  return Object.fromEntries(
    Object.entries(renditions).map(([q, r]) => [q, loudnessGain(m, targetLufs, tpLimit, undefined, undefined, r.true_peak_dbtp === null ? Number.NaN : r.true_peak_dbtp)]),
  );
}

// ───────────────────────── Bandwidth & jejak upsampling ─────────────────────────
export const STANDARD_RATES = [44_100, 48_000, 88_200, 96_000, 176_400, 192_000] as const;

export interface BandwidthResult {
  /** Frekuensi tertinggi dengan energi di atas lantai derau (Hz). */
  bandwidth_hz: number;
  /** Penurunan tajam (dB) di sekitar batas — ciri lowpass/kodek lossy. */
  slope_db: number;
}

/**
 * Bandwidth efektif dari spektrum daya rata-rata (dB, bin 0..N/2). Lantai derau = median 5% bin teratas; batas = bin
 * tertinggi (setelah diratakan) yang masih ≥ lantai + `marginDb`.
 */
export function analyzeBandwidth(avgDb: ArrayLike<number>, sampleRate: number, marginDb = 10, relDb = 80): BandwidthResult | null {
  const n = avgDb.length;
  if (n < 64) return null;
  const hz = (k: number) => (k * sampleRate) / 2 / (n - 1);
  // Ratakan (rata-rata bergerak ±w bin ≈ 150 Hz) agar tidak terkecoh bin tunggal.
  const w = Math.max(2, Math.round(150 / hz(1) / 2));
  const sm = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, k - w); j <= Math.min(n - 1, k + w); j++) {
      s += avgDb[j]!;
      c++;
    }
    sm[k] = s / c;
  }
  const top = Array.from(sm.subarray(Math.floor(n * 0.95))).sort((a, b) => a - b);
  const floor = top[Math.floor(top.length / 2)]!;
  // Referensi: tingkat tengah di 1–8 kHz — bila lebih rendah dari lantai (senyap) → tidak dapat dinilai.
  const ref = Array.from(sm.subarray(Math.floor(1000 / hz(1)), Math.floor(8000 / hz(1)))).sort((a, b) => a - b)[Math.floor((8000 - 1000) / hz(1) / 2)];
  if (ref == null) return null;
  // Tidak terpisah dari lantai di atas → isi sampai Nyquist (mis. derau lebar); hanya sinyal praktis senyap yang tidak dinilai.
  if (ref < floor + 25) return ref < -100 ? null : { bandwidth_hz: Math.round(hz(n - 1)), slope_db: 0 };
  // Ambang "ada isi": ≥ lantai + marginDb DAN ≥ level tengah − relDb. Syarat kedua penting pada master 24-bit: lantai kuantisasi
  // (~ −140 dB) jauh di bawah kebocoran filter resampler (~ −90 dB), sehingga tanpa itu hasil upsample tampak "berisi" sampai tinggi.
  // relDb sengaja konservatif (80 dB) agar hi-res sungguhan dengan ultrasonik lemah tidak salah ditandai.
  const thr = Math.max(floor + marginDb, ref - relDb);
  let kmax = 0;
  for (let k = n - 1; k > 0; k--) {
    if (sm[k]! >= thr) {
      kmax = k;
      break;
    }
  }
  if (!kmax) return null;
  const mean = (a: number, b: number) => {
    let s = 0;
    let c = 0;
    for (let k = Math.max(0, Math.floor(a / hz(1))); k <= Math.min(n - 1, Math.floor(b / hz(1))); k++) (s += sm[k]!), c++;
    return c ? s / c : floor;
  };
  const bw = hz(kmax);
  const slope = mean(bw - 1500, bw - 500) - mean(bw + 300, bw + 1300);
  return { bandwidth_hz: Math.round(bw), slope_db: Math.round(slope * 10) / 10 };
}

/** Sample rate standar terkecil yang Nyquist-nya menampung bandwidth (toleransi 2,5 kHz untuk kulit transisi filter resampler (ffmpeg swr menjulur ±3 kHz di atas Nyquist asal)). */
export function effectiveSampleRate(bandwidthHz: number, actualRate: number): number {
  const need = bandwidthHz - 2500;
  for (const r of STANDARD_RATES) if (r / 2 >= need && r <= actualRate) return r;
  return actualRate;
}

export type QcFlag = 'upsampled_rate' | 'padded_bit_depth' | 'lossy_origin_suspect' | 'true_peak_over' | 'too_quiet' | 'analysis_partial';

export interface AudioQc {
  version: number;
  /** Detik audio yang dianalisis. */
  analyzed_s: number;
  bandwidth_hz?: number;
  slope_db?: number;
  effective_sample_rate?: number;
  effective_bit_depth?: number;
  flags: QcFlag[];
}

/** Fraksi sampel dengan bit rendah aktif → bit-depth efektif 16 pada master 24-bit (dekode s32 rata-kiri). */
export function paddedBitDepth(samples: Int32Array, claimedBits: number): { effective: number; ratio: number } {
  if (claimedBits <= 16 || samples.length < 4096) return { effective: claimedBits, ratio: 1 };
  let nz = 0;
  let active = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    if (s === 0) continue;
    nz++;
    if (s & 0xff00) active++; // byte terendah 24-bit (bit 8–15 pada s32 rata-kiri)
  }
  if (nz < 2048) return { effective: claimedBits, ratio: 1 };
  const ratio = active / nz;
  return { effective: ratio < 0.001 ? 16 : claimedBits, ratio };
}

/** Putusan QC dari pengukuran. Tidak pernah menolak master — hanya menandai & menentukan resolusi efektif. */
export function qcVerdict(o: {
  sampleRate: number;
  bitDepth: number;
  lossless: boolean;
  bandwidth?: BandwidthResult | null;
  padded?: { effective: number } | null;
  loudness?: LoudnessMeasure | null;
  analyzedS: number;
  tpLimit?: number;
}): AudioQc {
  const flags: QcFlag[] = [];
  const qc: AudioQc = { version: QC_VERSION, analyzed_s: Math.round(o.analyzedS), flags };
  if (o.bandwidth) {
    qc.bandwidth_hz = o.bandwidth.bandwidth_hz;
    qc.slope_db = o.bandwidth.slope_db;
    if (o.lossless && o.sampleRate > 48_000) {
      const eff = effectiveSampleRate(o.bandwidth.bandwidth_hz, o.sampleRate);
      // Hanya bila selisihnya berarti (≥ 1,5×): 88,2 vs 96 kHz tidak menghemat apa pun dan bukan "palsu".
      if (eff * 1.5 <= o.sampleRate) {
        qc.effective_sample_rate = eff;
        flags.push('upsampled_rate');
      }
    }
    // Lowpass tajam tepat di pita khas MP3/AAC pada master "lossless" ≤ 48 kHz → kemungkinan sumber lossy dibungkus FLAC/WAV.
    if (o.lossless && o.sampleRate <= 48_000 && o.bandwidth.slope_db >= 35 && o.bandwidth.bandwidth_hz >= 15_000 && o.bandwidth.bandwidth_hz <= 20_800) flags.push('lossy_origin_suspect');
  }
  if (o.padded && o.padded.effective < o.bitDepth) {
    qc.effective_bit_depth = o.padded.effective;
    flags.push('padded_bit_depth');
  }
  if (o.loudness) {
    if (o.loudness.true_peak_dbtp > (o.tpLimit ?? 0) + 1) flags.push('true_peak_over'); // > tpLimit+1 (default 0 dBTP) = clipping antar-sampel
    if (o.loudness.integrated_lufs < -30) flags.push('too_quiet');
  }
  return qc;
}

// ───────────────────────── Spektrum rata-rata (untuk analyzeBandwidth) ─────────────────────────
/** Akumulator daya spektrum rata-rata: `push()` PCM mono float, `result()` = dB per bin (0..N/2). */
export class AvgSpectrum {
  readonly bins: number;
  private readonly win: Float64Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private readonly acc: Float64Array;
  private buf = new Float32Array(0);
  frames = 0;
  constructor(readonly fftSize = 4096) {
    this.bins = fftSize / 2 + 1;
    this.win = new Float64Array(fftSize);
    for (let i = 0; i < fftSize; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / fftSize);
    this.cos = new Float64Array(fftSize / 2);
    this.sin = new Float64Array(fftSize / 2);
    for (let i = 0; i < fftSize / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / fftSize);
      this.sin[i] = Math.sin((2 * Math.PI * i) / fftSize);
    }
    this.re = new Float64Array(fftSize);
    this.im = new Float64Array(fftSize);
    this.acc = new Float64Array(this.bins);
  }
  push(pcm: Float32Array) {
    const n = this.fftSize;
    const all = new Float32Array(this.buf.length + pcm.length);
    all.set(this.buf);
    all.set(pcm, this.buf.length);
    let off = 0;
    while (off + n <= all.length) {
      let energy = 0;
      for (let i = 0; i < n; i++) {
        const v = all[off + i]! * this.win[i]!;
        this.re[i] = v;
        this.im[i] = 0;
        energy += v * v;
      }
      off += n;
      if (energy < 1e-6) continue; // frame hening tidak ikut rata-rata
      fft(this.re, this.im, this.cos, this.sin);
      for (let k = 0; k < this.bins; k++) this.acc[k]! += this.re[k]! * this.re[k]! + this.im[k]! * this.im[k]!;
      this.frames++;
    }
    this.buf = all.slice(off);
  }
  result(): Float64Array | null {
    if (this.frames < 8) return null;
    const out = new Float64Array(this.bins);
    for (let k = 0; k < this.bins; k++) out[k] = 10 * Math.log10(this.acc[k]! / this.frames + 1e-20);
    return out;
  }
}

// ───────────────────────── Estimasi egress ─────────────────────────
/** Perkiraan bitrate (kbps) rendisi menurut kualitas & label codec (FLAC ≈ 60% PCM). Untuk laporan biaya, bukan penagihan. */
export function estimateKbps(quality: string, codecLabel: string | null | undefined): number {
  if (quality === 'low') return 64;
  if (quality === 'normal') return 160;
  if (quality === 'high') return 320;
  const m = /(\d+)\s*\/\s*(\d+(?:\.\d+)?)/.exec(codecLabel ?? '');
  const bits = m ? Number(m[1]) : 16;
  const khz = m ? Number(m[2]) : 44.1;
  return Math.round(bits * khz * 1000 * 2 * 0.6 / 1000);
}

/** GB untuk `playedMs` pada `kbps`. */
export const gbFor = (playedMs: number, kbps: number) => (playedMs / 1000) * kbps * 1000 / 8 / 1e9;
