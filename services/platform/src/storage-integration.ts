import { assertPublicRelay, buildS3Store, callService, config, HttpError, probeObjectStore, type IntegrationConfig, type ProbeResult } from '@rave/service-kit';

/**
 * Integrasi `storage` (S3 bucket): meta status/penerapan dan uji koneksi nyata.
 * KEPUTUSAN: driver TIDAK di-hot-swap. catalog & finance membaca konfigurasi SEKALI saat start; perubahan dasbor baru aktif setelah
 * keduanya di-restart. Berkas lama tidak dipindah otomatis — hanya daftar langkah (checklist) yang ditampilkan.
 */

export type StorageDriver = 'local' | 's3';
export interface ServiceStorageStatus {
  service: 'catalog' | 'finance';
  driver: StorageDriver;
  source: 'dashboard' | 'env';
  fallback_reason?: string;
  bucket?: string;
  endpoint_host?: string;
  region?: string;
  path_style?: boolean;
  started_at: string | null;
}
export type Transition = 'local_to_s3' | 's3_to_local' | 's3_changed' | null;
export interface ChecklistItem {
  id: string;
  text: string;
  text_en: string;
}

/** Driver efektif dari baris dasbor (atau env bila belum diatur). */
export function desiredDriver(cfg: IntegrationConfig | null, env: NodeJS.ProcessEnv = process.env): StorageDriver {
  if (cfg) return cfg.provider === 's3' ? 's3' : 'local';
  return (env.STORAGE_DRIVER ?? 'local').trim().toLowerCase() === 's3' ? 's3' : 'local';
}

const idOf = (c: IntegrationConfig | null, env: NodeJS.ProcessEnv = process.env) =>
  c ? `${c.config.S3_BUCKET ?? ''}|${c.config.S3_ENDPOINT ?? ''}` : `${env.S3_BUCKET ?? ''}|${env.S3_ENDPOINT ?? ''}`;

export function transitionOf(from: StorageDriver, to: StorageDriver, sameTarget = true): Transition {
  if (from === 'local' && to === 's3') return 'local_to_s3';
  if (from === 's3' && to === 'local') return 's3_to_local';
  if (from === 's3' && to === 's3' && !sameTarget) return 's3_changed';
  return null;
}
/** Transisi dari konfigurasi lama (efektif) ke yang baru; dipakai PUT/DELETE. */
export function transitionBetween(prev: IntegrationConfig | null, next: IntegrationConfig | null, env: NodeJS.ProcessEnv = process.env): Transition {
  return transitionOf(desiredDriver(prev, env), desiredDriver(next, env), idOf(prev, env) === idOf(next, env));
}

export function checklistFor(t: Transition): ChecklistItem[] {
  if (t === 'local_to_s3' || t === 's3_changed')
    return [
      { id: 'test', text: 'Jalankan "Uji koneksi" sampai semua langkah hijau.', text_en: 'Run "Test connection" until every step is green.' },
      { id: 'migrate', text: 'Salin berkas lama ke bucket SEBELUM restart: npm run storage:migrate -- --dry-run lalu nyata (idempoten; ulangi sampai "dipindah: 0"). Lihat docs/DEPLOYMENT.md "Migrasi berkas lama ke bucket".', text_en: 'Copy existing files to the bucket BEFORE restarting: npm run storage:migrate -- --dry-run then for real (idempotent; repeat until "moved: 0"). See docs/DEPLOYMENT.md.' },
      { id: 'backup', text: 'Pastikan bucket punya backup/versioning dan volume lokal tetap dipertahankan sebagai cadangan.', text_en: 'Ensure the bucket has backup/versioning and keep the local volume as a fallback.' },
      { id: 'restart', text: 'Restart catalog dan finance pada jam sepi agar konfigurasi baru aktif.', text_en: 'Restart catalog and finance during a quiet period to activate the new configuration.' },
      ...(t === 's3_changed' ? [{ id: 'old-bucket', text: 'Bucket/endpoint berubah: berkas di bucket lama TIDAK ikut pindah — salin dulu (storage:migrate memakai bucket baru; untuk salinan antar-bucket gunakan alat vendor).', text_en: 'Bucket/endpoint changed: files in the old bucket do NOT move — copy them first (storage:migrate targets the new bucket; use vendor tools for bucket-to-bucket copy).' }] : []),
    ];
  if (t === 's3_to_local')
    return [
      { id: 'eviction', text: 'Matikan eviction cache: UPLOAD_CACHE_EVICT=0 (env catalog) dan pastikan job sudah berhenti.', text_en: 'Turn off cache eviction: UPLOAD_CACHE_EVICT=0 (catalog env) and make sure the job has stopped.' },
      { id: 'hydrate', text: 'Unduh balik semua objek ke disk SEBELUM restart: npm run storage:hydrate -- --dry-run lalu nyata (laporan harus bersih, tanpa berkas hilang di kedua sisi). Invoice PDF (prefiks invoices/) juga harus disalin ke volume invoices.', text_en: 'Download all objects back to disk BEFORE restarting: npm run storage:hydrate -- --dry-run then for real (report must be clean). Invoice PDFs (invoices/ prefix) must also be copied to the invoices volume.' },
      { id: 'restart', text: 'Restart catalog dan finance. Unggahan langsung ke bucket yang belum "complete" akan gagal — lakukan di jam sepi.', text_en: 'Restart catalog and finance. Direct-to-bucket uploads not yet completed will fail — do it during a quiet period.' },
      { id: 'keep', text: 'Jangan hapus isi bucket sampai disk terverifikasi lengkap.', text_en: 'Do not delete bucket contents until the disk copy is verified complete.' },
    ];
  return [];
}

export interface StorageMeta {
  applies: 'after_restart';
  services: ('catalog' | 'finance')[];
  /** Driver yang tersimpan (efektif bila dasbor dihapus → env). */
  configured_driver: StorageDriver;
  /** Status proses yang sedang berjalan; null = service tak terjangkau. */
  active: { catalog: ServiceStorageStatus | null; finance: ServiceStorageStatus | null };
  /** true = ada perubahan tersimpan yang belum aktif di salah satu service; null = tak bisa dipastikan (service tak terjangkau). */
  pending_restart: boolean | null;
  transition: Transition;
  checklist: ChecklistItem[];
}

export async function fetchActive(svc: 'catalog' | 'finance'): Promise<ServiceStorageStatus | null> {
  try {
    return await callService<ServiceStorageStatus>('platform', svc, '/internal/storage/status');
  } catch {
    return null;
  }
}

export function buildStorageMeta(cfg: IntegrationConfig | null, active: StorageMeta['active'], transition?: Transition): StorageMeta {
  const configured = desiredDriver(cfg);
  const statuses = [active.catalog, active.finance];
  let pending: boolean | null = false;
  for (const s of statuses) {
    if (!s) {
      pending = pending ? true : null;
      continue;
    }
    const stale = cfg ? !!s.started_at && Date.parse(s.started_at) < Date.parse(cfg.updated_at) : s.source === 'dashboard';
    if (stale || s.driver !== configured) pending = true;
  }
  // Transisi eksplisit (perubahan yang baru disimpan) menang; bila tidak ada (mis. PUT diulang saat penerapan masih pending) hitung dari
  // driver yang AKTIF di catalog ke yang tersimpan — sama seperti GET, sehingga checklist tidak hilang.
  const wantBucket = cfg ? cfg.config.S3_BUCKET : process.env.S3_BUCKET;
  const derived = active.catalog && pending ? transitionOf(active.catalog.driver, configured, active.catalog.bucket === wantBucket) : null;
  const t = transition ?? derived;
  return { applies: 'after_restart', services: ['catalog', 'finance'], configured_driver: configured, active, pending_restart: pending, transition: t, checklist: checklistFor(t) };
}

export async function storageMeta(cfg: IntegrationConfig | null, transition?: Transition): Promise<StorageMeta> {
  const [catalog, finance] = await Promise.all([fetchActive('catalog'), fetchActive('finance')]);
  return buildStorageMeta(cfg, { catalog, finance }, transition);
}

/** Probe nyata ke bucket dengan konfigurasi tersimpan. Endpoint di-resolve & diperiksa (SSRF) sebelum dipanggil di produksi. */
export async function runStorageTest(cfg: IntegrationConfig): Promise<ProbeResult | { ok: false; failed_step: null; steps: []; message: string; message_en: string }> {
  if (cfg.provider !== 's3') return { ok: false, failed_step: null, steps: [], message: 'Provider disk lokal tidak memakai bucket — pilih S3-compatible untuk menguji.', message_en: 'The local-disk provider has no bucket — choose S3-compatible to test.' };
  const get = (k: string) => cfg.secrets[k] || cfg.config[k] || undefined;
  let store;
  try {
    store = buildS3Store(get, !config.isDev, 10_000, { guardEgress: !config.isDev });
  } catch (e) {
    if ((e as { code?: string })?.code === 'EPRIVATEADDR') return PRIVATE_REFUSED;
    return { ok: false, failed_step: null, steps: [], message: 'Konfigurasi tidak lengkap atau tidak valid (periksa endpoint, bucket, dan kunci).', message_en: 'Configuration incomplete or invalid (check endpoint, bucket and keys).' };
  }
  try {
    await assertPublicRelay(get('S3_ENDPOINT')!);
  } catch {
    return PRIVATE_REFUSED;
  }
  // Satu probe sekaligus per proses: tiap uji = 4 request keluar (≤10 dtk/langkah); cegah penumpukan/amplifikasi dari klik beruntun.
  if (probing) throw new HttpError(429, 'Too Many Requests', 'Uji koneksi penyimpanan lain sedang berjalan — coba lagi sebentar.');
  probing = true;
  try {
    return await probeObjectStore(store);
  } finally {
    probing = false;
  }
}
let probing = false;
const PRIVATE_REFUSED: { ok: false; failed_step: null; steps: []; message: string; message_en: string } = { ok: false, failed_step: null, steps: [], message: 'S3_ENDPOINT mengarah ke alamat internal/privat atau tidak ter-resolve — ditolak.', message_en: 'S3_ENDPOINT points to an internal/private address or does not resolve — refused.' };
