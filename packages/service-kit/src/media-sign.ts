import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { settings } from './settings.js';

/**
 * Tanda tangan URL media berbatas waktu (HMAC MEDIA_SIGNING_SECRET) — dipakai playback untuk semua berkas yang tidak
 * publik (master asli + rendisi khusus Premium AAC 320 / FLAC) dan diverifikasi catalog saat menyajikan berkas.
 * Tautan yang bocor kedaluwarsa sendiri.
 */
const mac = (path: string, exp: number) => createHmac('sha256', config.mediaSigningSecret).update(`media:${path}:${exp}`).digest('base64url');
const signUntil = (path: string, exp: number) => `${path}?exp=${exp}&sig=${mac(path, exp)}`;
const nowSec = () => Math.floor(Date.now() / 1000);

/** Batas atas masa berlaku yang diterima verifikator: pagar bila ada penanda tangan yang keliru menerbitkan tautan berumur panjang. */
const MAX_TTL_SEC = 2 * 86_400;
/** Toleransi selisih jam antara host penanda tangan & verifikator. */
const LEEWAY_SEC = 60;

export function signMediaUrl(url: string, ttlSec: number): string {
  return signUntil(url.split('?')[0], nowSec() + ttlSec);
}

/**
 * Seperti `signMediaUrl`, tetapi `exp` dibulatkan ke atas ke batas jendela: semua sesi dalam satu jendela menerima URL yang
 * identik per berkas (ramah cache). Berlaku antara `minTtlSec` dan `minTtlSec + windowSec`.
 */
export function signMediaUrlWindowed(url: string, minTtlSec: number, windowSec: number): string {
  return signUntil(url.split('?')[0], Math.ceil((nowSec() + minTtlSec) / windowSec) * windowSec);
}

export type MediaSigStatus = 'signed' | 'unsigned' | 'invalid' | 'expired';

export function checkMediaSig(path: string, exp: unknown, sig: unknown): MediaSigStatus {
  if (exp === undefined && sig === undefined) return 'unsigned';
  const e = Number(exp);
  if (!Number.isFinite(e) || typeof sig !== 'string') return 'invalid';
  const a = Buffer.from(mac(path, e));
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'invalid';
  const left = e - nowSec();
  if (left < -LEEWAY_SEC) return 'expired';
  return left > MAX_TTL_SEC + LEEWAY_SEC ? 'invalid' : 'signed';
}

/** Prefiks URL bucket uploads yang disajikan catalog. */
export const MEDIA_PREFIX = '/v1/catalog/media/';

/** Rendisi streaming gratis (AAC 64 / AAC 160, lihat catalog/src/audio.ts → `<id>.low.m4a` / `<id>.normal.m4a`). */
const FREE_RENDITION = /^[\w-]+\.(low|normal)\.m4a$/i;
/** Gambar (artwork rilis, foto/sampul artis, sampul playlist). Upload artwork hanya menerima ekstensi ini. */
const IMAGE_FILE = /^[\w-]+\.(jpe?g|png|webp)$/i;
/** Audio kampanye iklan yang diunggah Back Office (`<id>.ad.mp3`) — konten siaran, bukan master berhak cipta. */
const AD_AUDIO = /^[\w-]+\.ad\.(mp3|m4a|aac|ogg|opus)$/i;

/** Kelas berkas untuk metrik akses media (tanpa nama berkas). */
export function mediaClass(file: string): 'free_rendition' | 'premium' | 'image' | 'ad' | 'master' {
  if (FREE_RENDITION.test(file)) return 'free_rendition';
  if (IMAGE_FILE.test(file)) return 'image';
  if (AD_AUDIO.test(file)) return 'ad';
  return /\.(high\.m4a|lossless\.flac)$/i.test(file) ? 'premium' : 'master';
}

/** Saklar bertahap ADR-0009: public (tanpa tanda tangan) → sign (ditandatangani, belum diwajibkan) → enforce (wajib). */
export const freeRenditionAccess = () => settings.get<'public' | 'sign' | 'enforce'>('streaming.free_rendition_access');

/**
 * Berkas di bucket uploads yang boleh disajikan tanpa tanda tangan: hanya gambar, audio iklan, dan rendisi gratis selama
 * saklar `streaming.free_rendition_access` belum `enforce` (daftar putih).
 * Selain itu — master asli apa pun ekstensinya (wav/flac/aiff/alac/mp3/ogg/opus/m4a), rendisi Premium,
 * atau berkas tak dikenal — wajib URL bertanda tangan (`signMediaUrl`).
 */
export function isPublicMediaFile(file: string): boolean {
  return IMAGE_FILE.test(file) || AD_AUDIO.test(file) || (FREE_RENDITION.test(file) && freeRenditionAccess() !== 'enforce');
}

/**
 * Tanda tangani URL media bila berkasnya tidak publik. Rendisi gratis ditandatangani per jendela sejak mode `sign`.
 * URL eksternal (data demo/seed) dikembalikan apa adanya.
 */
export function signProtectedMediaUrl(url: string, ttlSec: number): string {
  const path = url.split(/[?#]/)[0];
  if (!path.startsWith(MEDIA_PREFIX)) return url;
  const file = path.slice(MEDIA_PREFIX.length);
  if (FREE_RENDITION.test(file) && freeRenditionAccess() !== 'public') return signMediaUrlWindowed(path, ttlSec, settings.num('streaming.free_url_window_seconds'));
  return isPublicMediaFile(file) ? path : signMediaUrl(path, ttlSec);
}
