import { mkdirSync } from 'node:fs';
import { readdir, rm, stat, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { etagMd5, requireService, fetchIntegrationStrict, md5File, resolveObjectStore, setIntegrationCaller, storageStartPolicy, uuidv7, type Db, type Job, type ObjectStore, type StorageRuntime } from '@rave/service-kit';

/** Penyimpanan upload dev (<root>/storage/uploads). Produksi: bucket quarantine via presigned URL (TDD §11.3). */
export const UPLOAD_DIR = process.env.UPLOAD_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'storage', 'uploads');
mkdirSync(UPLOAD_DIR, { recursive: true });

/**
 * Object storage S3-compatible (ADR-0006). `null` = driver `local` (bawaan): seluruh perilaku disk lokal persis seperti sebelumnya.
 * Driver s3: bucket = sumber kebenaran (`uploads/<nama>`), UPLOAD_DIR = cache kerja (ffmpeg/varian gambar butuh berkas lokal);
 * unggahan langsung klien mendarat di karantina `incoming/` dan baru dipindah ke `uploads/` setelah validasi server.
 */
setIntegrationCaller('catalog');
const underTest = !!process.env.VITEST || process.env.NODE_ENV === 'test';
const policy = storageStartPolicy();
/**
 * Driver ditentukan SEKALI saat start: konfigurasi dasbor (Platform → Integrasi → Penyimpanan) menang atas env; platform tak terjangkau
 * → env + peringatan. Tidak ada hot-swap (berisiko memecah data) — perubahan dasbor berlaku setelah restart.
 */
export const storageRuntime: StorageRuntime = await resolveObjectStore({ service: 'catalog', fetchConfig: () => fetchIntegrationStrict('storage'), ...policy, warn: underTest ? () => {} : undefined });
export const store: ObjectStore | null = storageRuntime.store;
/** Driver yang SEDANG aktif di proses ini (tanpa rahasia) — dibaca platform untuk menampilkan "tersimpan tapi belum aktif". */
export const storageStatus = () => ({ service: 'catalog', ...Object.fromEntries(Object.entries(storageRuntime).filter(([k]) => k !== 'store')) });
export function storageStatusRoutes(app: FastifyInstance) {
  app.get('/internal/storage/status', { preHandler: requireService }, async () => storageStatus());
}
export const UPLOADS_PREFIX = 'uploads/';
export const INCOMING_PREFIX = 'incoming/';

export const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
};
export const contentTypeOf = (name: string) => MIME[name.slice(name.lastIndexOf('.')).toLowerCase()] ?? 'application/octet-stream';

/**
 * Negative cache nama media yang tidak ada di bucket (±60 dtk, maks 2000 entri, FIFO): GET publik tanpa login ke nama acak
 * tidak boleh memicu panggilan bucket berulang. Dibersihkan saat upload dengan nama itu selesai (`forgetMissing`).
 */
const MISSING_TTL_MS = 60_000;
const MISSING_MAX = 2000;
const missing = new Map<string, number>();
export function isKnownMissing(name: string, now = Date.now()): boolean {
  const exp = missing.get(name);
  if (exp === undefined) return false;
  if (exp > now) return true;
  missing.delete(name);
  return false;
}
export function markMissing(name: string, now = Date.now()) {
  missing.delete(name);
  missing.set(name, now + MISSING_TTL_MS);
  while (missing.size > MISSING_MAX) missing.delete(missing.keys().next().value as string);
}
export const forgetMissing = (name: string) => void missing.delete(name);

/** Nama berkas upload yang sah (satu segmen, tanpa titik di depan) — penjaga traversal sebelum menyentuh disk/bucket. */
const SAFE_NAME = /^[\w][\w.-]*$/;

export interface EnsureLocalOptions {
  /**
   * `force` = tandai berkas baru dipakai SEKARANG (tanpa throttle 10 mnt). Wajib untuk pemanggil job panjang
   * (transcode, offline, spektrum) agar berkas yang sedang diproses tidak jadi kandidat eviction.
   */
  touch?: 'throttled' | 'force';
}

/** Unduhan in-flight per nama: permintaan serentak untuk berkas yang sama berbagi satu GET ke bucket. */
const inflight = new Map<string, Promise<boolean>>();

/**
 * Pastikan berkas ada di UPLOAD_DIR (unduh dari bucket bila hilang dari cache).
 * - `false` = tidak ada di mana pun / nama tidak sah / bukan berkas biasa.
 * - melempar = galat bucket (jaringan, 403, 5xx): BUKAN berarti "tidak ada" — pemanggil memutuskan (coba ulang / jangan cache hasil).
 * Pemanggil bertanggung jawab atas otorisasi akses SEBELUM memanggil ini (fungsi ini hanya soal lokasi berkas).
 * Bila eviction cache menyala, setiap pemakaian menandai berkas "baru dipakai" (LRU; throttle 1×/10 mnt kecuali `touch: 'force'`).
 */
export async function ensureLocal(name: string, opts: EnsureLocalOptions = {}): Promise<boolean> {
  if (!SAFE_NAME.test(name) || name.endsWith('.part')) return false;
  const path = join(UPLOAD_DIR, name);
  const st = await stat(path).catch(() => null);
  if (st) {
    if (!st.isFile()) return false;
    if (cacheEvictionEnabled()) await touchLocal(path, opts.touch === 'force');
    return true;
  }
  if (!store || isKnownMissing(name)) return false;
  let job = inflight.get(name);
  if (!job) {
    job = (async () => {
      const ok = await store.downloadTo(`${UPLOADS_PREFIX}${name}`, path, `${path}.${uuidv7()}.part`);
      if (!ok) markMissing(name);
      return ok;
    })().finally(() => inflight.delete(name));
    inflight.set(name, job);
  }
  return job;
}

/** Tandai berkas cache baru dipakai (atime). Tanpa `force`: dibatasi 1×/10 menit per berkas agar tidak menulis metadata tiap request. */
async function touchLocal(path: string, force: boolean): Promise<void> {
  try {
    const st = await stat(path);
    if (force || Date.now() - st.atimeMs > 10 * 60_000) await utimes(path, new Date(), st.mtime);
  } catch {
    /* hilang di tengah jalan / read-only: bukan masalah */
  }
}

// ── Eviction cache lokal (ADR-0006 tahap 2) ─────────────────────────────────────────────────────────────
// MATI secara bawaan. Hanya berarti pada driver s3 (bucket = sumber kebenaran); pada driver local UPLOAD_DIR adalah satu-satunya salinan.
export const cacheEvictionEnabled = () => store !== null && process.env.UPLOAD_CACHE_EVICT === '1';

/** Env angka: kosong/tidak ada/bukan angka/negatif → bawaan; selain itu dibulatkan & dijepit ke `min` (0 sah bila min = 0, tidak jadi bawaan). */
function envInt(name: string, def: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.max(min, Math.floor(n)) : def;
}
/** Batas total cache (MB), minimum 64. */
const cacheMaxBytes = () => envInt('UPLOAD_CACHE_MAX_MB', 2048, 64) * 1024 * 1024;
/**
 * Umur minimum tak terpakai (menit) sebelum boleh dievict. Bawaan 150 > STALE_MIN transcode (120): master yang sedang di-encode
 * tidak pernah dievict. Minimum 0 (hanya untuk uji/ops sadar risiko; 0 = tanpa perlindungan umur).
 */
export const cacheMinAgeMs = () => envInt('UPLOAD_CACHE_MIN_AGE_MIN', 150, 0) * 60_000;
/** Opt-in eksplisit: bila ETag bukan MD5 (multipart/SSE-KMS/SSE-C), bandingkan ukuran saja. Lebih lemah — jangan dinyalakan tanpa alasan. */
const evictSizeOnly = () => process.env.UPLOAD_CACHE_EVICT_SIZE_ONLY === '1';

/** Berkas turunan lokal (tidak ada di bucket) / sementara: tidak pernah jadi kandidat eviction. */
const isEvictable = (name: string) => SAFE_NAME.test(name) && !name.startsWith('ofl-') && !name.endsWith('.part');

export interface EvictResult {
  scannedBytes: number;
  evicted: number;
  freedBytes: number;
}

/**
 * Hapus berkas cache yang paling lama tak dipakai (LRU berdasarkan max(atime, mtime)) hingga total ≤ `maxBytes`.
 * Pengaman: hanya berkas langsung di `dir` (subfolder variants/spectrum tak disentuh), bukan `ofl-*`/`.part`, tidak dipakai dalam
 * `minAgeMs` terakhir, dan HANYA dihapus bila bucket terkonfirmasi punya salinan IDENTIK: MD5 lokal == ETag MD5 polos (ukuran saja
 * tidak cukup). ETag non-MD5 → dilewati kecuali `sizeOnly` (UPLOAD_CACHE_EVICT_SIZE_ONLY=1). Tepat sebelum `rm`, berkas di-stat ulang:
 * ukuran/mtime/atime berubah atau masuk jendela minAge → dilewati. Galat bucket → dilewati, bukan dihapus.
 */
export async function evictLocalCache(
  o: { dir?: string; store?: Pick<ObjectStore, 'head'> | null; maxBytes?: number; minAgeMs?: number; now?: number; sizeOnly?: boolean } = {},
): Promise<EvictResult> {
  const dir = o.dir ?? UPLOAD_DIR;
  const st = o.store === undefined ? store : o.store;
  const maxBytes = o.maxBytes ?? cacheMaxBytes();
  const minAge = o.minAgeMs ?? cacheMinAgeMs();
  const sizeOnly = o.sizeOnly ?? evictSizeOnly();
  const nowMs = () => o.now ?? Date.now();
  const out: EvictResult = { scannedBytes: 0, evicted: 0, freedBytes: 0 };
  if (!st) return out;
  const files: { name: string; size: number; used: number; atime: number; mtime: number }[] = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    try {
      const s = await stat(join(dir, ent.name));
      out.scannedBytes += s.size;
      if (isEvictable(ent.name)) files.push({ name: ent.name, size: s.size, used: Math.max(s.atimeMs, s.mtimeMs), atime: s.atimeMs, mtime: s.mtimeMs });
    } catch {
      /* hilang di tengah pemindaian */
    }
  }
  let total = out.scannedBytes;
  if (total <= maxBytes) return out;
  files.sort((a, b) => a.used - b.used);
  for (const f of files) {
    if (total <= maxBytes) break;
    if (nowMs() - f.used < minAge) break; // terurut: sisanya lebih baru lagi
    const path = join(dir, f.name);
    try {
      const remote = await st.head(`${UPLOADS_PREFIX}${f.name}`);
      if (!remote || remote.size !== f.size) continue;
      const rmd5 = etagMd5(remote.etag);
      if (rmd5) {
        if ((await md5File(path)) !== rmd5) continue; // ukuran sama, isi beda → salinan lokal mungkin satu-satunya yang benar
      } else if (!sizeOnly) continue; // ETag bukan MD5 → tidak bisa membuktikan identik
      // Stat ulang tepat sebelum rm: berkas dipakai/ditulis ulang sejak pemindaian (atau selama hashing) → biarkan.
      const now = await stat(path);
      if (now.size !== f.size || now.mtimeMs !== f.mtime || now.atimeMs !== f.atime || nowMs() - Math.max(now.atimeMs, now.mtimeMs) < minAge) continue;
      await rm(path, { force: true });
      total -= f.size;
      out.evicted++;
      out.freedBytes += f.size;
    } catch {
      /* bucket bermasalah / berkas hilang → biarkan */
    }
  }
  return out;
}

/** Job periodik eviction; tanpa efek bila UPLOAD_CACHE_EVICT bukan "1" atau driver local. */
export const cacheEvictionJob: Job = {
  name: 'upload-cache-evict',
  everyMs: 10 * 60_000,
  async run({ log }) {
    if (!cacheEvictionEnabled()) return;
    const r = await evictLocalCache();
    if (r.evicted) log.info({ evicted: r.evicted, freedBytes: r.freedBytes, cacheBytes: r.scannedBytes - r.freedBytes }, 'cache upload lokal dievict (salinan bucket terkonfirmasi)');
  },
};

/** Salin berkas hasil olahan lokal (rendisi, dll.) ke bucket; no-op pada driver local. */
export async function mirrorLocal(name: string): Promise<void> {
  if (store) await store.putFile(`${UPLOADS_PREFIX}${name}`, join(UPLOAD_DIR, name), contentTypeOf(name));
}

/** Total byte upload selesai (untuk kuota) — dari tabel uploads, bukan readdir/stat seluruh bucket. Produksi: metrik object storage. */
export async function uploadsBytes(db: Db): Promise<number> {
  const r = await db.one<{ b: string }>(`SELECT coalesce(sum(size), 0)::bigint AS b FROM uploads WHERE completed_at IS NOT NULL`);
  return Number(r?.b ?? 0);
}

/** Baca dimensi PNG/JPEG dari header (validasi artwork REQ-STU-01) tanpa dependensi. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** Info WAV (sample rate, bit depth, durasi) untuk validasi master (min 16-bit/44,1 kHz). */
export function wavInfo(buf: Buffer): { sampleRate: number; bitDepth: number; durationMs: number } | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let i = 12;
  let sampleRate = 0;
  let bitDepth = 0;
  let byteRate = 0;
  while (i + 8 <= buf.length) {
    const id = buf.toString('ascii', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    if (id === 'fmt ') {
      sampleRate = buf.readUInt32LE(i + 12);
      byteRate = buf.readUInt32LE(i + 16);
      bitDepth = buf.readUInt16LE(i + 22);
    } else if (id === 'data' && byteRate) {
      return { sampleRate, bitDepth, durationMs: Math.round((size / byteRate) * 1000) };
    }
    i += 8 + size + (size % 2);
  }
  return sampleRate ? { sampleRate, bitDepth, durationMs: 0 } : null;
}
