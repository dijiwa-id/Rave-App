import { existsSync, mkdirSync } from 'node:fs';
import { readdir, rm, stat, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createObjectStore, uuidv7, type Db, type Job, type ObjectStore } from '@rave/service-kit';

/** Penyimpanan upload dev (<root>/storage/uploads). Produksi: bucket quarantine via presigned URL (TDD §11.3). */
export const UPLOAD_DIR = process.env.UPLOAD_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'storage', 'uploads');
mkdirSync(UPLOAD_DIR, { recursive: true });

/**
 * Object storage S3-compatible (ADR-0006). `null` = driver `local` (bawaan): seluruh perilaku disk lokal persis seperti sebelumnya.
 * Driver s3: bucket = sumber kebenaran (`uploads/<nama>`), UPLOAD_DIR = cache kerja (ffmpeg/varian gambar butuh berkas lokal);
 * unggahan langsung klien mendarat di karantina `incoming/` dan baru dipindah ke `uploads/` setelah validasi server.
 */
export const store: ObjectStore | null = createObjectStore();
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

/**
 * Pastikan berkas ada di UPLOAD_DIR (unduh dari bucket bila hilang dari cache). false = tidak ada di mana pun / nama tidak sah.
 * Pemanggil bertanggung jawab atas otorisasi akses SEBELUM memanggil ini (fungsi ini hanya soal lokasi berkas).
 * Bila eviction cache menyala, setiap pemakaian menandai berkas "baru dipakai" (LRU).
 */
export async function ensureLocal(name: string): Promise<boolean> {
  if (!SAFE_NAME.test(name)) return false;
  const path = join(UPLOAD_DIR, name);
  if (existsSync(path)) {
    if (cacheEvictionEnabled()) await touchLocal(path);
    return true;
  }
  if (!store || isKnownMissing(name)) return false;
  const ok = await store.downloadTo(`${UPLOADS_PREFIX}${name}`, path, `${path}.${uuidv7()}.part`);
  if (!ok) markMissing(name);
  return ok;
}

/** Tandai berkas cache baru dipakai (atime) — dibatasi 1×/10 menit per berkas agar tidak menulis metadata tiap request. */
async function touchLocal(path: string): Promise<void> {
  try {
    const st = await stat(path);
    if (Date.now() - st.atimeMs > 10 * 60_000) await utimes(path, new Date(), st.mtime);
  } catch {
    /* hilang di tengah jalan / read-only: bukan masalah */
  }
}

// ── Eviction cache lokal (ADR-0006 tahap 2) ─────────────────────────────────────────────────────────────
// MATI secara bawaan. Hanya berarti pada driver s3 (bucket = sumber kebenaran); pada driver local UPLOAD_DIR adalah satu-satunya salinan.
export const cacheEvictionEnabled = () => store !== null && process.env.UPLOAD_CACHE_EVICT === '1';
const cacheMaxBytes = () => Math.max(64, Number(process.env.UPLOAD_CACHE_MAX_MB) || 2048) * 1024 * 1024;
const cacheMinAgeMs = () => Math.max(1, Number(process.env.UPLOAD_CACHE_MIN_AGE_MIN) || 30) * 60_000;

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
 * `minAgeMs` terakhir (berkas yang sedang di-stream/di-ffmpeg-kan), dan HANYA dihapus bila bucket terkonfirmasi punya salinan
 * dengan ukuran sama (HEAD) — salinan tunggal tidak pernah dihapus. Galat bucket → berkas dilewati, bukan dihapus.
 */
export async function evictLocalCache(
  o: { dir?: string; store?: Pick<ObjectStore, 'head'> | null; maxBytes?: number; minAgeMs?: number; now?: number } = {},
): Promise<EvictResult> {
  const dir = o.dir ?? UPLOAD_DIR;
  const st = o.store === undefined ? store : o.store;
  const maxBytes = o.maxBytes ?? cacheMaxBytes();
  const minAge = o.minAgeMs ?? cacheMinAgeMs();
  const now = o.now ?? Date.now();
  const out: EvictResult = { scannedBytes: 0, evicted: 0, freedBytes: 0 };
  if (!st) return out;
  const files: { name: string; size: number; used: number }[] = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    try {
      const s = await stat(join(dir, ent.name));
      out.scannedBytes += s.size;
      if (isEvictable(ent.name)) files.push({ name: ent.name, size: s.size, used: Math.max(s.atimeMs, s.mtimeMs) });
    } catch {
      /* hilang di tengah pemindaian */
    }
  }
  let total = out.scannedBytes;
  if (total <= maxBytes) return out;
  files.sort((a, b) => a.used - b.used);
  for (const f of files) {
    if (total <= maxBytes) break;
    if (now - f.used < minAge) break; // terurut: sisanya lebih baru lagi
    try {
      const remote = await st.head(`${UPLOADS_PREFIX}${f.name}`);
      if (!remote || remote.size !== f.size) continue;
      await rm(join(dir, f.name), { force: true });
      total -= f.size;
      out.evicted++;
      out.freedBytes += f.size;
    } catch {
      /* bucket bermasalah → biarkan di cache */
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
