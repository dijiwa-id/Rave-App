import { AUDIO_UPLOAD_TYPES, type AudioMeta } from '@rave/domain/audio';
import { api, ApiError, forceRefresh } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { currentLocale } from '@/lib/i18n';
import { toast } from '@/components/ui';

/** Format master yang diterima (server memvalidasi isi berkas dengan ffmpeg). Lossless → tersedia Lossless untuk Premium. */
export const AUDIO_ACCEPT = '.wav,.flac,.aif,.aiff,.m4a,.alac,.mp3,.aac,.ogg,.opus,audio/*';
/** Gambar yang diterima server (JPEG/PNG — dimensi divalidasi dari header berkas). */
export const IMAGE_ACCEPT = 'image/png,image/jpeg,.png,.jpg,.jpeg';

/**
 * Unggah berkas ke bucket uploads catalog (dua langkah: daftar → PUT biner) dan kembalikan URL publiknya.
 * `purpose: 'playlist'` = sampul playlist pengguna, `'category'` = gambar kategori Jelajahi (≤ 8 MB, ≥ 300 px); default artwork/master rilis Artist Studio.
 * Peringatan validasi dari server (mis. master lossy, gambar bukan persegi) ditampilkan sebagai toast info.
 */
export async function uploadFile(file: File, kind: 'audio' | 'artwork', purpose: 'release' | 'playlist' | 'category' | 'podcast' | 'ad' | 'avatar' | 'news' = 'release'): Promise<string> {
  const u = await api<{ upload_id: string; upload_url: string; public_url: string }>('/v1/studio/uploads', {
    // MIME kosong (umum untuk .flac/.aiff di Windows) → server menentukan dari ekstensi.
    body: { kind, purpose, filename: file.name, content_type: file.type || 'application/octet-stream', size: file.size },
  });
  const r = await api<{ public_url?: string; warnings?: string[] }>(u.upload_url, { method: 'PUT', body: file });
  for (const w of r?.warnings ?? []) toast.info(w);
  return r?.public_url ?? u.public_url;
}

// ------------------------------------------------------------ Unggah dengan progres (Artist Studio)

export type TranscodeStatus = 'none' | 'pending' | 'processing' | 'done' | 'failed' | 'skipped';
export interface UploadResult {
  upload_id: string;
  url: string;
  meta: Partial<AudioMeta> & { width?: number; height?: number };
  warnings: string[];
  transcode_status: TranscodeStatus;
}
export interface UploadProgress {
  loaded: number;
  total: number;
}

const extOf = (name: string) => (name.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? '').toLowerCase();

/** Cek berkas sebelum diunggah (ekstensi & ukuran) — server tetap memvalidasi isi berkas. */
export function precheckFile(file: File, kind: 'audio' | 'artwork', maxMb: number): 'type' | 'size' | 'empty' | null {
  const ext = extOf(file.name);
  if (kind === 'audio' ? !AUDIO_UPLOAD_TYPES[ext] : !['.jpg', '.jpeg', '.png'].includes(ext)) return 'type';
  if (!file.size) return 'empty';
  if (file.size > maxMb * 1024 * 1024) return 'size';
  return null;
}

/** Target PUT langsung ke bucket (presigned) dari POST /v1/studio/uploads — hanya ada bila driver storage s3. */
export interface DirectTarget {
  method?: 'PUT';
  url: string;
  headers?: Record<string, string>;
  expires_in?: number;
  complete_url: string;
}
const FORBIDDEN_HEADERS = new Set(['content-length', 'host']);

/** PUT biner lewat XHR (fetch belum punya progres unggah). Token kedaluwarsa → refresh sekali lalu ulangi. */
function putWithProgress(url: string, file: File, onProgress: (p: UploadProgress) => void, signal?: AbortSignal, retried = false, direct?: DirectTarget): Promise<any> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const xhr = new XMLHttpRequest();
    xhr.open(direct?.method ?? 'PUT', url);
    if (direct) {
      // Presigned ke bucket: JANGAN kirim token API (kredensial tidak boleh bocor ke origin lain); header yang
      // ikut ditandatangani dikirim persis. content-length dilarang diset XHR — browser mengisinya dari body.
      for (const [k, v] of Object.entries(direct.headers ?? {})) if (!FORBIDDEN_HEADERS.has(k.toLowerCase())) xhr.setRequestHeader(k, v);
    } else {
      const token = useAuth.getState().accessToken;
      if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
      xhr.setRequestHeader('accept-language', currentLocale());
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    }
    xhr.upload.onprogress = (e) =>
      onProgress({
        loaded: e.loaded,
        total: e.lengthComputable ? e.total : file.size,
      });
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    xhr.onerror = () => reject(new ApiError(0, { title: 'Network error' }));
    xhr.onload = async () => {
      signal?.removeEventListener('abort', onAbort);
      let data: any = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = { detail: xhr.responseText };
      }
      if (!direct && xhr.status === 401 && !retried && useAuth.getState().refreshToken && (await forceRefresh())) {
        putWithProgress(url, file, onProgress, signal, true).then(resolve, reject);
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) reject(new ApiError(xhr.status, data ?? { title: xhr.statusText }));
      else resolve(data);
    };
    xhr.send(file);
  });
}

/**
 * Unggah dua langkah (daftar → PUT biner) dengan progres byte nyata. `onSent` dipanggil saat semua byte terkirim —
 * server lalu memeriksa isi berkas (ffprobe/dimensi gambar) sebelum menjawab.
 */
export async function uploadWithProgress(
  file: File,
  kind: 'audio' | 'artwork',
  o: {
    onProgress?: (p: UploadProgress) => void;
    onSent?: () => void;
    signal?: AbortSignal;
    /** Default 'release'. 'event' (poster event promotor) wajib disertai `orgId`. */
    purpose?: 'release' | 'event';
    orgId?: string;
  } = {},
): Promise<UploadResult> {
  const u = await api<{
    upload_id: string;
    upload_url: string;
    public_url: string;
    direct?: DirectTarget;
  }>('/v1/studio/uploads', {
    body: {
      kind,
      purpose: o.purpose ?? 'release',
      ...(o.orgId ? { org_id: o.orgId } : {}),
      filename: file.name,
      content_type: file.type || 'application/octet-stream',
      size: file.size,
    },
    signal: o.signal,
  });
  let sent = false;
  let sentNotified = false; // onSent sekali saja walau jatuh ke fallback setelah PUT direct 100%
  const progress = (p: UploadProgress) => {
    o.onProgress?.(p);
    if (!sent && p.loaded >= p.total) {
      sent = true;
      if (!sentNotified) {
        sentNotified = true;
        o.onSent?.();
      }
    }
  };
  let r: any;
  let viaDirect = false;
  if (u.direct?.url && u.direct.complete_url) {
    try {
      await putWithProgress(u.direct.url, file, progress, o.signal, false, u.direct);
      viaDirect = true;
    } catch (e) {
      // Dibatalkan pengguna → berhenti. Selain itu (CORS/jaringan/presigned kedaluwarsa) tak ada objek yang sah di bucket,
      // jadi aman jatuh ke jalur lewat API; server mengklaim upload secara atomik sehingga tak ada pemrosesan ganda.
      if (isAbort(e)) throw e;
      sent = false;
      o.onProgress?.({ loaded: 0, total: file.size });
    }
    if (viaDirect) r = await completeDirect(u.direct.complete_url, u.upload_id, o.signal);
  }
  if (!viaDirect) r = await putWithProgress(u.upload_url, file, progress, o.signal);
  return {
    upload_id: u.upload_id,
    url: r?.public_url ?? u.public_url,
    meta: r?.meta ?? {},
    warnings: r?.warnings ?? [],
    transcode_status: r?.transcode_status ?? 'none',
  };
}

const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === 'AbortError';

/** Selaras nginx `proxy_read_timeout 300s` + klaim basi server 10 mnt: complete master besar (GET bucket + ffprobe + putFile) bisa lama. */
const COMPLETE_TIMEOUT_MS = 10 * 60_000;
/** Batas total polling status setelah complete yang hasilnya tidak pasti. */
const POLL_DEADLINE_MS = 10 * 60_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Hasil complete tidak pasti: jaringan putus (TypeError), 409 (sudah/sedang diproses), atau gateway 502/503/504 (server bisa saja tetap selesai). */
const isAmbiguous = (e: unknown) => e instanceof TypeError || (e instanceof ApiError && [409, 502, 503, 504].includes(e.status));

interface StatusResp {
  completed_at: string | null;
  processing?: boolean;
  public_url?: string | null;
  meta?: UploadResult['meta'];
  warnings?: string[];
  transcode_status?: TranscodeStatus;
}

/**
 * Polling GET /v1/studio/uploads/:id (milik sendiri) sampai `completed_at` terisi → hasil berbentuk sama dengan complete.
 * `null` = tidak selesai & tidak ada yang memproses (dua kali berturut-turut) → server tidak pernah/ gagal memproses.
 * Melewati batas waktu → ApiError 504 yang jelas.
 */
async function pollCompleted(uploadId: string, signal?: AbortSignal): Promise<StatusResp | null> {
  const t0 = Date.now();
  let idle = 0;
  for (let i = 0; ; i++) {
    if (Date.now() - t0 > POLL_DEADLINE_MS) throw new ApiError(504, { title: 'Gateway Timeout', detail: 'Upload belum selesai diproses server; periksa lagi sebentar atau unggah ulang.' });
    await sleep(Math.min(1000 + i * 500, 5000), signal);
    let st: StatusResp;
    try {
      st = await api<StatusResp>(`/v1/studio/uploads/${uploadId}`, { signal });
    } catch (e) {
      if (e instanceof TypeError || (e instanceof ApiError && e.status >= 500)) continue; // sementara; coba lagi
      throw e;
    }
    if (st.completed_at) return st;
    idle = st.processing ? 0 : idle + 1;
    if (idle >= 2) return null;
  }
}

/**
 * Konfirmasi unggahan langsung. Server memprosesnya dengan klaim atomik, jadi complete kedua tidak memproses ulang:
 * bila respons hilang/lambat (TypeError, 409, 502-504) kita polling status sampai selesai dan memakai hasilnya,
 * alih-alih melaporkan gagal padahal server sukses. Galat validasi (4xx lain) langsung dilempar.
 */
async function completeDirect(path: string, uploadId: string, signal?: AbortSignal) {
  let reissued = false;
  for (;;) {
    try {
      return await api<any>(path, { method: 'POST', body: {}, signal: signal ?? AbortSignal.timeout(COMPLETE_TIMEOUT_MS) });
    } catch (e) {
      if (isAbort(e) || !isAmbiguous(e)) throw e;
      const st = await pollCompleted(uploadId, signal);
      if (st) return st;
      // Tak ada yang memproses & belum selesai: permintaan tidak pernah sampai/ gagal → ulangi complete sekali (bukan untuk 409).
      if (reissued || e instanceof ApiError) throw e;
      reissued = true;
    }
  }
}

/** Status pengolahan upload (GET /v1/studio/uploads/:id) — dipolling selama transcoding. */
export const uploadStatus = (id: string, signal?: AbortSignal) =>
  api<{
    transcode_status: TranscodeStatus;
    transcode_error: string | null;
    audio_meta: AudioMeta | null;
  }>(`/v1/studio/uploads/${id}`, { signal });
