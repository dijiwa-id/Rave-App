// Probe master audio & transcoding rendisi streaming dengan ffmpeg (ffmpeg-static di dev, FFMPEG_PATH di image produksi).
// Antrean = kolom uploads.transcode_status (diklaim FOR UPDATE SKIP LOCKED) → aman untuk banyak replika & pulih setelah restart.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setPriority } from 'node:os';
import { join } from 'node:path';
import {
  isLosslessCodec,
  LOSSY_PROFILE,
  losslessLabel,
  losslessTarget,
  plannedRenditions,
  RENDITION_SETTING,
  type AudioMeta,
  type Rendition,
  type RenditionQuality,
  type Renditions,
} from '@rave/domain/audio';
import { AvgSpectrum, analyzeBandwidth, paddedBitDepth, parseEbur128, qcVerdict, QC_VERSION, type AudioQc, type LoudnessMeasure } from '@rave/domain/audio-qc';
import { qualityPolicy, settings, wakeJob, type Job } from '@rave/service-kit';
import { ensureLocal, mirrorLocal, UPLOAD_DIR } from './storage.js';
import { enqueueSpectrumForUpload } from './spectrum.js';

const require = createRequire(import.meta.url);

let cachedFfmpeg: string | null | undefined;
/** Lokasi ffmpeg: FFMPEG_PATH → paket ffmpeg-static → null (transcoding tidak tersedia). */
export function ffmpegPath(): string | null {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;
  if (process.env.FFMPEG_PATH) return (cachedFfmpeg = existsSync(process.env.FFMPEG_PATH) ? process.env.FFMPEG_PATH : null);
  try {
    const p = require('ffmpeg-static') as string | null;
    cachedFfmpeg = p && existsSync(p) ? p : null;
  } catch {
    cachedFfmpeg = null;
  }
  return cachedFfmpeg;
}

/** Versi singkat dari baris pertama `ffmpeg -version` ("ffmpeg version 8.1.4 Copyright …" → "8.1.4"); null bila tak dikenali. */
export function parseFfmpegVersion(out: string): string | null {
  const m = /^ffmpeg version (\S+)/m.exec(out);
  const v = m?.[1]?.replace(/[^\w.+~-]/g, '').slice(0, 40);
  return v || null;
}

let cachedVersion: Promise<string | null> | undefined;
/**
 * Versi ffmpeg yang dipakai encode (di-cache per proses; null bila gagal dibaca — tidak pernah melempar). Dicatat di log
 * job dan metadata rendisi (`encoder`) agar hasil encode bisa dilacak/diulang (dev ffmpeg-static ≠ image produksi).
 */
export function ffmpegVersion(): Promise<string | null> {
  if (cachedVersion) return cachedVersion;
  const bin = ffmpegPath();
  if (!bin) return Promise.resolve(null);
  return (cachedVersion = new Promise((resolve) => {
    let out = '';
    const p = spawn(bin, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const t = setTimeout(() => p.kill('SIGKILL'), 10_000);
    p.stdout.on('data', (c: Buffer) => (out = (out + c.toString()).slice(0, 4000)));
    p.on('error', () => (clearTimeout(t), resolve(null)));
    p.on('close', () => (clearTimeout(t), resolve(parseFfmpegVersion(out))));
  }));
}

/**
 * Nilai nice proses ffmpeg latar (transcode, QC, spektrum): `FFMPEG_NICE` (0–19), bawaan 10. Di VPS 2 GB, encode tidak
 * boleh merebut CPU dari API & penyajian media. 0 = prioritas normal.
 */
export function ffmpegNice(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.FFMPEG_NICE ?? 10);
  return Number.isInteger(n) ? Math.max(0, Math.min(19, n)) : 10;
}

/**
 * Turunkan prioritas CPU proses anak lewat setpriority(2) (setara `nice`, tanpa biner tambahan di image). Aman bila tidak
 * didukung (Windows/izin/proses sudah selesai): pekerjaan tetap berjalan di prioritas normal.
 */
export function lowerPriority(pid: number | undefined, nice = ffmpegNice()): boolean {
  if (!pid || nice <= 0) return false;
  try {
    setPriority(pid, nice);
    return true;
  } catch {
    return false;
  }
}

/** Jalankan ffmpeg dengan batas waktu; kembalikan kode keluar + stderr (dipangkas). `background` = prioritas CPU rendah. */
function runFfmpeg(args: string[], timeoutMs: number, opts: { background?: boolean } = {}): Promise<{ code: number; stderr: string }> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new Error('ffmpeg tidak tersedia di server (set FFMPEG_PATH)'));
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (opts.background) lowerPriority(p.pid);
    let err = '';
    p.stderr.on('data', (c: Buffer) => {
      err += c.toString();
      if (err.length > 64_000) err = err.slice(-32_000);
    });
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', (e) => (clearTimeout(t), reject(e)));
    p.on('close', (code, signal) => {
      clearTimeout(t);
      if (signal === 'SIGKILL') return reject(new Error(`ffmpeg melewati batas waktu ${Math.round(timeoutMs / 1000)} dtk`));
      resolve({ code: code ?? 1, stderr: err });
    });
  });
}

/**
 * Dekode sumber audio (berkas lokal atau URL http/https) ke PCM mono float32 pada `sampleRate`, dialirkan ke `onChunk`.
 * Dibatasi waktu & durasi (`maxSeconds`). Tidak menulis berkas apa pun.
 */
export function decodePcm(
  src: string,
  sampleRate: number,
  onChunk: (pcm: Float32Array) => void,
  opts: { timeoutMs: number; maxSeconds: number; startSeconds?: number },
): Promise<void> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new Error('ffmpeg tidak tersedia di server (set FFMPEG_PATH)'));
  // URL eksternal diunduh oleh Node lalu dialirkan ke stdin ffmpeg (build statis ffmpeg tidak andal untuk TLS/DNS).
  const remote = /^https?:\/\//i.test(src);
  const args = [
    '-hide_banner', '-loglevel', 'error', ...(remote ? [] : ['-nostdin']),
    ...(opts.startSeconds && !remote ? ['-ss', String(opts.startSeconds)] : []),
    '-i', remote ? 'pipe:0' : src, '-map', '0:a:0', '-vn', '-t', String(opts.maxSeconds),
    '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1',
  ];
  return new Promise((resolve, reject) => {
    let err = '';
    const p = spawn(bin, args, { stdio: [remote ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    lowerPriority(p.pid); // QC & spektrum = pekerjaan latar
    const abort = new AbortController();
    if (remote) {
      p.stdin!.on('error', () => {}); // ffmpeg selesai lebih dulu (batas -t) → EPIPE wajar
      void (async () => {
        try {
          const res = await fetch(src, { signal: abort.signal, redirect: 'follow' });
          if (!res.ok || !res.body) throw new Error(`unduh audio gagal (${res.status})`);
          let total = 0;
          for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
            total += c.length;
            if (total > 400 * 1024 * 1024) throw new Error('berkas audio eksternal terlalu besar');
            if (!p.stdin!.write(c)) await new Promise((r) => p.stdin!.once('drain', r));
            if (p.exitCode !== null) break;
          }
        } catch (e) {
          if (!abort.signal.aborted) err += ` ${(e as Error).message}`;
        } finally {
          p.stdin!.end();
        }
      })();
    }
    let rest: Buffer | null = null;
    let failed: Error | null = null;
    p.stderr!.on('data', (c: Buffer) => {
      err = (err + c.toString()).slice(-4000);
    });
    p.stdout!.on('data', (c: Buffer) => {
      if (failed) return;
      let buf = rest ? Buffer.concat([rest, c]) : c;
      const usable = buf.length - (buf.length % 4);
      rest = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
      if (!usable) return;
      // Salin ke buffer yang selaras 4 byte sebelum dibaca sebagai Float32Array.
      const aligned = new Float32Array(usable / 4);
      new Uint8Array(aligned.buffer).set(buf.subarray(0, usable));
      buf = Buffer.alloc(0);
      try {
        onChunk(aligned);
      } catch (e) {
        failed = e as Error;
        p.kill('SIGKILL');
      }
    });
    const t = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs);
    p.on('error', (e) => (clearTimeout(t), abort.abort(), reject(e)));
    p.on('close', (code, signal) => {
      clearTimeout(t);
      abort.abort();
      if (failed) return reject(failed);
      if (signal === 'SIGKILL') return reject(new Error(`dekode melewati batas waktu ${Math.round(opts.timeoutMs / 1000)} dtk`));
      if (code !== 0) return reject(new Error(`ffmpeg dekode gagal: ${err.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`));
      resolve();
    });
  });
}

/** Baca format, codec, sample rate, bit depth, kanal, bitrate & durasi dari berkas apa pun yang dikenali ffmpeg. */
export async function probeAudio(path: string): Promise<AudioMeta | null> {
  const { stderr } = await runFfmpeg(['-i', path], 30_000);
  const audio = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Audio: ([^\n]+)/.exec(stderr)?.[1];
  if (!audio) return null;
  const codec = /^([\w-]+)/.exec(audio)?.[1] ?? 'unknown';
  const sampleRate = Number(/(\d+) Hz/.exec(audio)?.[1] ?? 0);
  const ch = /Hz, ([^,]+)/.exec(audio)?.[1] ?? '';
  const channels = ch.includes('mono') ? 1 : ch.includes('stereo') ? 2 : Number(/(\d+) channels/.exec(ch)?.[1] ?? 2);
  const lossless = isLosslessCodec(codec);
  let bitDepth = 0;
  if (lossless) {
    const explicit = /\((\d+) bit\)/.exec(audio)?.[1];
    const pcm = /^pcm_[suf](\d+)/.exec(codec)?.[1];
    const fmt = /, (s16|s32|s24|flt|dbl)p?\b/.exec(audio)?.[1];
    bitDepth = Number(explicit ?? pcm ?? (fmt === 's16' ? 16 : fmt === 's24' ? 24 : fmt === 's32' ? 32 : fmt ? 32 : 16));
  }
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const durationMs = d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : 0;
  const kbps = Number(/(\d+) kb\/s/.exec(audio)?.[1] ?? /bitrate: (\d+) kb\/s/.exec(stderr)?.[1] ?? 0);
  const format = /Input #0, ([^,\n]+)/.exec(stderr)?.[1] ?? 'unknown';
  return { format, codec, lossless, sample_rate: sampleRate, bit_depth: bitDepth, channels, bitrate_kbps: kbps, duration_ms: durationMs };
}

/** Rendisi yang aktif menurut pengaturan Super Admin (`transcoding.renditions`). */
export function enabledRenditions(): RenditionQuality[] {
  const list = settings.get<string[]>('transcoding.renditions') ?? [];
  return [...new Set(list.map((x) => RENDITION_SETTING[String(x).trim()]).filter(Boolean))];
}

const fileOf = (stored: string, q: RenditionQuality) => `${stored.replace(/\.[^.]+$/, '')}.${q}.${q === 'lossless' ? 'flac' : 'm4a'}`;

/** Satu rendisi → berkas di bucket uploads (ditulis ke .part lalu rename atomik). */
async function encode(src: string, stored: string, q: RenditionQuality, m: AudioMeta, timeoutMs: number): Promise<Rendition> {
  const name = fileOf(stored, q);
  const out = join(UPLOAD_DIR, name);
  const part = `${out}.part`;
  const common = ['-y', '-i', src, '-map', '0:a:0', '-vn', '-map_metadata', '-1'];
  let args: string[];
  let label: string;
  if (q === 'lossless') {
    // FLAC dari master lossless; resolusi dibatasi kebijakan `streaming.lossless_max_resolution` (default 24/96).
    const { sample_rate: rate, bit_depth: depth } = losslessTarget(m, qualityPolicy().losslessCap);
    // Turun dari >16 ke 16 bit: dither segitiga (tanpa dither, pemangkasan menambah distorsi kuantisasi).
    const dither = depth <= 16 && m.bit_depth > 16 ? ['-af', 'aresample=dither_method=triangular_hp'] : [];
    args = [...common, ...dither, '-c:a', 'flac', '-compression_level', '5', '-ar', String(rate), '-sample_fmt', depth > 16 ? 's32' : 's16', ...(depth > 16 ? ['-bits_per_raw_sample', '24'] : []), '-f', 'flac', part];
    label = losslessLabel('FLAC', { bit_depth: depth, sample_rate: rate });
  } else {
    const p = LOSSY_PROFILE[q];
    args = [...common, '-c:a', 'aac', '-b:a', `${p.kbps}k`, '-ac', '2', '-ar', '44100', '-movflags', '+faststart', '-f', 'mp4', part];
    label = p.label;
  }
  try {
    const r = await runFfmpeg(args, timeoutMs, { background: true });
    if (r.code !== 0) throw new Error(`ffmpeg ${q} gagal: ${r.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    await rename(part, out);
    await mirrorLocal(name); // driver s3: rendisi ikut ke bucket (no-op pada local)
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    throw e;
  }
  const ver = await ffmpegVersion();
  // Encode lossy bisa menaikkan puncak di atas master → ukur berkas hasilnya. Gagal = dibiarkan kosong, diisi renditionPeakBackfillJob.
  const peak = settings.bool('transcoding.qc_enabled') ? await measureTruePeak(out, timeoutMs).catch(() => undefined) : undefined;
  return { url: `/v1/catalog/media/${name}`, codec_label: label, bytes: (await stat(out)).size, ...(ver ? { encoder: `ffmpeg ${ver}` } : {}), ...(peak !== undefined ? { true_peak_dbtp: peak } : {}) };
}

// ───────────────────────── QC teknis & loudness (analisa: docs/ANALISA-AUDIO-PIPELINE.md §4.1–4.2) ─────────────────────────
const QC_WINDOW_S = 60;

/** Loudness EBU R128 seluruh berkas (ffmpeg `ebur128`); null bila senyap/tak terbaca. */
export async function measureLoudness(src: string, timeoutMs: number): Promise<LoudnessMeasure | null> {
  const r = await runFfmpeg(['-nostats', '-i', src, '-map', '0:a:0', '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], timeoutMs, { background: true });
  return parseEbur128(r.stderr);
}

/** True peak (dBTP) satu berkas; null bila senyap/tak terbaca. */
async function measureTruePeak(src: string, timeoutMs: number): Promise<number | null> {
  const tp = (await measureLoudness(src, timeoutMs))?.true_peak_dbtp;
  return tp != null && Number.isFinite(tp) ? tp : null;
}

/** Sampel kanal kiri 32-bit rata-kiri (24-bit → byte terendah = bit 8–15) selama `seconds` dari `start`. */
function decodeLeftS32(src: string, start: number, seconds: number, timeoutMs: number): Promise<Int32Array> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new Error('ffmpeg tidak tersedia di server (set FFMPEG_PATH)'));
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...(start > 0 ? ['-ss', String(start)] : []), '-i', src, '-map', '0:a:0', '-vn', '-t', String(seconds), '-af', 'pan=mono|c0=c0', '-f', 's32le', '-acodec', 'pcm_s32le', 'pipe:1'];
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    lowerPriority(p.pid);
    const chunks: Buffer[] = [];
    let err = '';
    p.stdout!.on('data', (c: Buffer) => chunks.push(c));
    p.stderr!.on('data', (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', (e) => (clearTimeout(t), reject(e)));
    p.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(`dekode s32 gagal: ${err.trim().slice(-200)}`));
      const buf = Buffer.concat(chunks);
      const usable = buf.length - (buf.length % 4);
      const out = new Int32Array(usable / 4);
      new Uint8Array(out.buffer).set(buf.subarray(0, usable));
      resolve(out);
    });
  });
}

/**
 * Analisis master: loudness (seluruh berkas), bandwidth efektif (jendela 60 dtk di tengah lagu), bit-depth efektif.
 * Setiap langkah terisolasi — kegagalan satu langkah tidak menggagalkan yang lain, dan fungsi ini TIDAK PERNAH melempar
 * (QC adalah informasi, bukan gerbang). Hasil selalu memuat objek `qc` agar upload tidak dianalisis berulang.
 */
export async function analyzeMaster(src: string, m: AudioMeta, log?: { warn: (o: object, msg: string) => void }): Promise<{ loudness: LoudnessMeasure | null; qc: AudioQc }> {
  const durS = (m.duration_ms || 0) / 1000;
  const timeoutMs = Math.min(MAX_RENDITION_TIMEOUT_MS, Math.max(120_000, durS * 4000));
  let loudness: LoudnessMeasure | null = null;
  let bandwidth: ReturnType<typeof analyzeBandwidth> = null;
  let padded: { effective: number } | null = null;
  let partial = false;
  let analyzedS = 0;
  try {
    loudness = await measureLoudness(src, timeoutMs);
  } catch (e) {
    partial = true;
    log?.warn({ err: (e as Error).message }, 'pengukuran loudness gagal');
  }
  if (m.lossless) {
    const start = Math.max(0, Math.min(durS * 0.3, durS - QC_WINDOW_S));
    const secs = Math.min(QC_WINDOW_S, durS || QC_WINDOW_S);
    try {
      const rate = Math.min(m.sample_rate || 44_100, 96_000);
      const spec = new AvgSpectrum(4096);
      await decodePcm(src, rate, (pcm) => spec.push(pcm), { timeoutMs: Math.max(60_000, secs * 4000), maxSeconds: secs, startSeconds: start });
      const avg = spec.result();
      bandwidth = avg ? analyzeBandwidth(avg, rate) : null;
      analyzedS = secs;
    } catch (e) {
      partial = true;
      log?.warn({ err: (e as Error).message }, 'analisis spektrum gagal');
    }
    if (m.bit_depth > 16) {
      try {
        padded = paddedBitDepth(await decodeLeftS32(src, start, Math.min(30, secs), 60_000), m.bit_depth);
      } catch (e) {
        partial = true;
        log?.warn({ err: (e as Error).message }, 'analisis bit-depth gagal');
      }
    }
  }
  const qc = qcVerdict({ sampleRate: m.sample_rate, bitDepth: m.bit_depth, lossless: m.lossless, bandwidth, padded, loudness, analyzedS, tpLimit: settings.num('transcoding.true_peak_dbtp') });
  if (partial) qc.flags.push('analysis_partial');
  return { loudness, qc };
}

/** Simpan hasil QC ke uploads.audio_meta (jsonb merge; resolusi efektif di tingkat atas dipakai kebijakan rendisi). */
export async function saveQc(db: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }, uploadId: string, r: { loudness: LoudnessMeasure | null; qc: AudioQc }): Promise<Partial<AudioMeta>> {
  const patch: Partial<AudioMeta> = { qc: r.qc };
  if (r.loudness) patch.loudness = r.loudness;
  if (r.qc.effective_sample_rate) patch.effective_sample_rate = r.qc.effective_sample_rate;
  if (r.qc.effective_bit_depth) patch.effective_bit_depth = r.qc.effective_bit_depth;
  await db.query(`UPDATE uploads SET audio_meta = coalesce(audio_meta, '{}'::jsonb) || $2::jsonb WHERE id = $1`, [uploadId, JSON.stringify(patch)]);
  return patch;
}

/**
 * Backfill QC untuk upload lama (sebelum fitur ini): satu upload per putaran agar tidak membebani VPS kecil; upload yang
 * masih antre transcoding dianalisis oleh transcodeJob sendiri. Gagal pun tetap menyimpan `qc` (flag analysis_partial) → tidak diulang.
 */
export const qcBackfillJob: Job = {
  name: 'audio-qc-backfill',
  everyMs: 2 * 60_000,
  async run({ db, log }) {
    if (!settings.bool('transcoding.qc_enabled') || !ffmpegPath()) return;
    const u = await db.one<{ id: string; stored_name: string; audio_meta: AudioMeta }>(
      `SELECT id, stored_name, audio_meta FROM uploads
        WHERE kind = 'audio' AND completed_at IS NOT NULL AND audio_meta IS NOT NULL AND NOT (audio_meta ? 'qc')
          AND transcode_status IN ('done', 'skipped', 'failed') ORDER BY created_at DESC LIMIT 1`,
    );
    if (!u) return;
    const src = join(UPLOAD_DIR, u.stored_name);
    const r = existsSync(src)
      ? await analyzeMaster(src, u.audio_meta, log)
      : { loudness: null, qc: { version: QC_VERSION, analyzed_s: 0, flags: ['analysis_partial'] } as AudioQc };
    await saveQc(db, u.id, r);
    log.info({ uploadId: u.id, flags: r.qc.flags }, 'QC audio (backfill) selesai');
  },
};

/**
 * Backfill true peak rendisi lama: satu upload per putaran (VPS kecil). Berkas hilang/tak terbaca disimpan null → tidak diulang;
 * galat bucket melempar → dicoba lagi putaran berikutnya.
 */
export const renditionPeakBackfillJob: Job = {
  name: 'audio-rendition-peak-backfill',
  everyMs: 2 * 60_000,
  async run({ db, log }) {
    if (!settings.bool('transcoding.qc_enabled') || !ffmpegPath()) return;
    const u = await db.one<{ id: string; duration_ms: number | null; renditions: Renditions }>(
      `SELECT id, (audio_meta->>'duration_ms')::float8 AS duration_ms, renditions FROM uploads
        WHERE kind = 'audio' AND completed_at IS NOT NULL AND transcode_status IN ('done', 'skipped', 'failed')
          AND EXISTS (SELECT 1 FROM jsonb_each(coalesce(renditions, '{}'::jsonb)) r WHERE r.value ? 'url' AND NOT (r.value ? 'true_peak_dbtp'))
        ORDER BY created_at DESC LIMIT 1`,
    );
    if (!u) return;
    const timeoutMs = Math.min(MAX_RENDITION_TIMEOUT_MS, Math.max(120_000, (u.duration_ms || 0) * 4));
    const peaks: Record<string, number | null> = {};
    for (const [q, r] of Object.entries(u.renditions)) {
      if (!r.url || r.true_peak_dbtp !== undefined) continue;
      const name = r.url.split('/').pop()!;
      peaks[q] = (await ensureLocal(name)) ? await measureTruePeak(join(UPLOAD_DIR, name), timeoutMs).catch(() => null) : null;
      // Hanya menambah satu kunci pada rendisi yang sama (url cocok): tidak menimpa hasil transcode yang selesai bersamaan.
      await db.query(
        `UPDATE uploads SET renditions = jsonb_set(renditions, ARRAY[$2::text, 'true_peak_dbtp'], $3::jsonb) WHERE id = $1 AND renditions->$2::text->>'url' = $4`,
        [u.id, q, JSON.stringify(peaks[q]), r.url],
      );
    }
    log.info({ uploadId: u.id, peaks }, 'true peak rendisi (backfill) selesai');
  },
};

/**
 * Hapus berkas `.part` (encode yang terhenti: proses mati/disk penuh) yang lebih tua dari `maxAgeMs`. Encode normal menulis ke `.part`
 * lalu rename atomik, jadi `.part` tua = sisa yang tidak akan pernah dipakai → membebani storage tanpa nilai.
 */
export async function purgeStaleParts(dir: string, maxAgeMs: number, now = Date.now()): Promise<number> {
  let n = 0;
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.endsWith('.part')) continue;
    const st = await stat(join(dir, f)).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > maxAgeMs) {
      await rm(join(dir, f), { force: true }).catch(() => {});
      n++;
    }
  }
  return n;
}

export const partCleanupJob: Job = {
  name: 'audio-part-cleanup',
  everyMs: 60 * 60_000,
  async run({ log }) {
    // Batas 6 jam > batas waktu terburuk satu encode (30 mnt) & STALE_MIN job (2 jam): encode yang masih berjalan tidak tersentuh.
    const n = await purgeStaleParts(UPLOAD_DIR, 6 * 3600_000);
    if (n) log.info({ removed: n }, 'berkas .part sisa encode dibersihkan');
  },
};

/** Status transcoding untuk upload audio yang baru selesai diunggah. */
export function initialTranscodeStatus(): 'pending' | 'skipped' {
  return settings.bool('transcoding.enabled') && ffmpegPath() ? 'pending' : 'skipped';
}

const MAX_ATTEMPTS = 3;
// Harus > waktu terburuk satu job (beberapa rendisi berurutan × batas per rendisi ≤ 30 mnt), agar replika lain
// tidak merebut & meng-encode ulang job yang masih berjalan.
const STALE_MIN = 120;
const MAX_RENDITION_TIMEOUT_MS = 30 * 60_000;

/**
 * Worker transcoding: klaim hingga `transcoding.max_concurrent_jobs` upload (pending, atau processing yang macet
 * > 2 jam karena instance mati), proses paralel, simpan rendisi. Gagal → dicoba ulang s.d. 3 kali.
 */
export const transcodeJob: Job = {
  name: 'audio-transcode',
  everyMs: 15_000,
  wake: true,
  async run({ db, log }) {
    if (!settings.bool('transcoding.enabled') || !ffmpegPath()) return;
    const limit = Math.max(1, Math.min(16, settings.num('transcoding.max_concurrent_jobs') || 1));
    const jobs = await db.tx(async (tx) =>
      (await tx.query<{ id: string; stored_name: string; audio_meta: AudioMeta; transcode_attempts: number; renditions: Renditions; lossless_requested_at: string | null }>(
        `UPDATE uploads SET transcode_status = 'processing', transcode_started_at = now(), transcode_attempts = transcode_attempts + 1
          WHERE id IN (
            SELECT id FROM uploads
             WHERE kind = 'audio' AND completed_at IS NOT NULL AND audio_meta IS NOT NULL
               AND (transcode_status = 'pending' OR (transcode_status = 'processing' AND transcode_started_at < now() - interval '${STALE_MIN} minutes'))
               AND transcode_attempts < ${MAX_ATTEMPTS}
             ORDER BY created_at
             LIMIT $1
             FOR UPDATE SKIP LOCKED)
          RETURNING id, stored_name, audio_meta, transcode_attempts, renditions, lossless_requested_at`,
        [limit],
      )).rows,
    );
    await Promise.all(
      jobs.map(async (j) => {
        const src = join(UPLOAD_DIR, j.stored_name);
        // Cache hilang → unduh dari bucket (driver s3). Gagal unduh dicatat (bukan senyap); langkah berikutnya melaporkan "berkas master tidak ditemukan".
        await ensureLocal(j.stored_name, { touch: 'force' }).catch((e) => log.warn({ uploadId: j.id, err: (e as Error).message }, 'ensureLocal master gagal'));
        // Kebijakan: FLAC hanya dibuat bila mode eager atau sudah diminta Premium; rendisi yang sudah ada tidak di-encode ulang.
        const have = j.renditions ?? {};
        // QC dulu (sekali per upload): resolusi efektif memengaruhi rencana rendisi lossless. Tidak pernah melempar.
        let meta = j.audio_meta;
        if (settings.bool('transcoding.qc_enabled') && !meta.qc && existsSync(src)) {
          const r = await analyzeMaster(src, meta, log);
          meta = { ...meta, ...(await saveQc(db, j.id, r)) };
          if (r.qc.flags.length) log.info({ uploadId: j.id, flags: r.qc.flags }, 'QC audio: master ditandai');
        }
        const plan = plannedRenditions(meta, enabledRenditions(), qualityPolicy(), !!j.lossless_requested_at).filter((q) => !have[q]?.url);
        // Batas waktu per rendisi: 4× durasi lagu, minimal 2 menit.
        const timeoutMs = Math.min(MAX_RENDITION_TIMEOUT_MS, Math.max(120_000, (meta.duration_ms || 0) * 4));
        const out: Renditions = {};
        try {
          if (!existsSync(src)) throw new Error('berkas master tidak ditemukan');
          for (const q of plan) {
            // Tandai master baru dipakai sebelum TIAP encode (job panjang) dan unduh ulang bila sempat ter-evict; galat bucket → job dicoba ulang.
            if (!(await ensureLocal(j.stored_name, { touch: 'force' })) || !existsSync(src)) throw new Error('berkas master tidak ditemukan');
            out[q] = await encode(src, j.stored_name, q, meta, timeoutMs);
          }
          await db.query(
            `UPDATE uploads SET renditions = coalesce(renditions, '{}'::jsonb) || $2::jsonb, transcode_status = 'done', transcode_error = NULL, transcoded_at = now() WHERE id = $1`,
            [j.id, JSON.stringify(out)],
          );
          log.info({ uploadId: j.id, renditions: Object.keys(out), ffmpeg: await ffmpegVersion() }, 'transcoding selesai');
          await enqueueSpectrumForUpload(db, j.stored_name); // tidak pernah melempar
        } catch (e) {
          const msg = (e as Error).message.slice(0, 500);
          const final = j.transcode_attempts >= MAX_ATTEMPTS;
          await db.query(`UPDATE uploads SET transcode_status = $2, transcode_error = $3 WHERE id = $1`, [j.id, final ? 'failed' : 'pending', msg]);
          log.error({ uploadId: j.id, attempt: j.transcode_attempts, err: msg, ffmpeg: await ffmpegVersion() }, final ? 'transcoding gagal permanen' : 'transcoding gagal, dicoba ulang');
        }
      }),
    );
    // Slot penuh → kemungkinan masih ada antrean; ambil batch berikutnya segera.
    if (jobs.length === limit) await wakeJob(db, 'audio-transcode');
  },
};


/**
 * Permintaan versi Lossless on-demand (dipanggil playback ketika Premium meminta Lossless yang belum ada).
 * Idempoten: menandai upload, lalu mengantrekan ulang ke worker bila transcoding tersedia. Tidak ada aksi bila
 * master bukan lossless, FLAC sudah ada, atau master sudah bisa dipakai ulang.
 */
export async function requestLossless(db: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }, uploadId: string): Promise<boolean> {
  const canEncode = settings.bool('transcoding.enabled') && !!ffmpegPath();
  const r = await db.query(
    `UPDATE uploads SET lossless_requested_at = coalesce(lossless_requested_at, now()),
            transcode_status = CASE WHEN $2 AND transcode_status IN ('done','failed','skipped') THEN 'pending' ELSE transcode_status END,
            transcode_attempts = CASE WHEN $2 AND transcode_status IN ('done','failed','skipped') THEN 0 ELSE transcode_attempts END
      WHERE id = $1 AND (audio_meta->>'lossless')::boolean IS TRUE AND NOT (coalesce(renditions, '{}'::jsonb) ? 'lossless')
        AND (lossless_requested_at IS NULL OR transcode_status IN ('done','failed','skipped'))
      RETURNING id`,
    [uploadId, canEncode],
  );
  return r.length > 0 && canEncode;
}
