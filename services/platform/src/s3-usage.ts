import {
  assertPublicRelay,
  buildS3Store,
  config,
  describeStorageError,
  fetchIntegrationStrict,
  measureBucketUsage,
  metricSet,
  ObjectStoreError,
  settings,
  type BucketUsage,
  type Db,
  type ObjectStore,
  type ServiceContext,
  type PrefixUsage,
} from '@rave/service-kit';
import { desiredDriver, fetchActive, type ServiceStorageStatus } from './storage-integration.js';

/**
 * Kapasitas bucket S3 (issue #38). Pemakaian = jumlah ukuran objek lewat ListObjectsV2 — S3 tidak punya API kapasitas/kuota standar,
 * kuota diisi admin (`storage.s3_quota_gb`). Dihitung HANYA oleh job latar belakang / pemicu manual (bukan saat request admin):
 * bucket besar = banyak request List (vendor bisa menagih) dan puluhan detik.
 */

const GB = 1024 ** 3;
const MANUAL_COOLDOWN_MS = 60_000;
const LIST_TIMEOUT_MS = 30_000;

export type S3UsageStatus = 'ok' | 'list_denied' | 'error' | 'never';
export interface S3Usage {
  bucket: string;
  endpoint_host: string;
  services: string[];
  used_bytes: number;
  objects: number;
  by_prefix: PrefixUsage[];
  quota_bytes: number | null;
  used_pct: number | null;
  warn_pct: number;
  over_warn: boolean;
  /** Waktu percobaan hitung terakhir (null = belum pernah). */
  measured_at: string | null;
  /** Waktu hitung sukses terakhir; angka di atas berasal dari sini. */
  last_ok_at: string | null;
  duration_ms: number | null;
  /** true = batas halaman/waktu tercapai; angka adalah batas bawah. */
  partial: boolean;
  status: S3UsageStatus;
  error?: string;
}

export const targetKey = (host: string, bucket: string) => `${host}|${bucket}`;

interface Target {
  key: string;
  bucket: string;
  host: string;
  get: (k: string) => string | undefined;
}

/** Bucket S3 dari konfigurasi tersimpan (dasbor, atau env bila belum diatur). null = driver local. */
export async function savedTarget(env: NodeJS.ProcessEnv = process.env): Promise<Target | null> {
  const cfg = await fetchIntegrationStrict('storage');
  if (desiredDriver(cfg, env) !== 's3') return null;
  const get = (k: string) => (cfg ? cfg.secrets[k] || cfg.config[k] || undefined : env[k]);
  const endpoint = get('S3_ENDPOINT')?.trim();
  const bucket = get('S3_BUCKET')?.trim();
  if (!endpoint || !bucket) return null;
  let host: string;
  try {
    host = new URL(endpoint).host;
  } catch {
    return null;
  }
  return { key: targetKey(host, bucket), bucket, host, get };
}

async function buildStore(t: Target): Promise<ObjectStore> {
  const guard = !config.isDev;
  const store = buildS3Store(t.get, guard, LIST_TIMEOUT_MS, { guardEgress: guard });
  await assertPublicRelay(t.get('S3_ENDPOINT')!);
  return store;
}

const toNum = (v: unknown) => Number(v ?? 0);

let running = false;
let lastStartedAt = 0;
export const isMeasuring = () => running;
/** Hanya untuk pengujian. */
export const resetManualCooldown = () => void (lastStartedAt = 0);

export interface MeasureDeps {
  store?: ObjectStore;
  now?: () => number;
}

/**
 * Hitung & simpan snapshot untuk bucket tersimpan. Tidak pernah melempar karena galat bucket — galat dicatat sebagai status
 * (`list_denied` untuk 403, `error` lainnya; pesan aman tanpa host/kunci). Satu hitung pada satu waktu.
 */
export async function measureNow(db: Db, deps: MeasureDeps = {}): Promise<{ ran: boolean; status?: S3UsageStatus }> {
  const t = await savedTarget();
  if (!t || running) return { ran: false };
  running = true;
  lastStartedAt = Date.now();
  const now = deps.now ?? Date.now;
  const t0 = now();
  try {
    let usage: BucketUsage | null = null;
    let status: S3UsageStatus = 'ok';
    let error: string | null = null;
    try {
      usage = await measureBucketUsage(deps.store ?? (await buildStore(t)), { now });
    } catch (e) {
      if (e instanceof ObjectStoreError && e.status === 403) {
        status = 'list_denied';
        error = 'Izin List belum diberikan pada kunci bucket (ListBucket). Kapasitas tidak dapat dihitung; upload/unduh tidak terpengaruh.';
      } else {
        status = 'error';
        error = describeStorageError(e)[0];
      }
    }
    const dur = Math.max(0, Math.round(now() - t0));
    await db.query(
      `INSERT INTO s3_usage_snapshots (target_key, bucket, endpoint_host, status, used_bytes, objects, by_prefix, partial, measured_at, last_ok_at, duration_ms, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,now(),CASE WHEN $4 = 'ok' THEN now() END,$9,$10)
       ON CONFLICT (target_key) DO UPDATE SET
         status = EXCLUDED.status, measured_at = now(), duration_ms = EXCLUDED.duration_ms, error = EXCLUDED.error,
         used_bytes = CASE WHEN EXCLUDED.status = 'ok' THEN EXCLUDED.used_bytes ELSE s3_usage_snapshots.used_bytes END,
         objects = CASE WHEN EXCLUDED.status = 'ok' THEN EXCLUDED.objects ELSE s3_usage_snapshots.objects END,
         by_prefix = CASE WHEN EXCLUDED.status = 'ok' THEN EXCLUDED.by_prefix ELSE s3_usage_snapshots.by_prefix END,
         partial = CASE WHEN EXCLUDED.status = 'ok' THEN EXCLUDED.partial ELSE s3_usage_snapshots.partial END,
         last_ok_at = CASE WHEN EXCLUDED.status = 'ok' THEN now() ELSE s3_usage_snapshots.last_ok_at END`,
      [t.key, t.bucket, t.host, status, usage?.bytes ?? 0, usage?.objects ?? 0, JSON.stringify(usage?.by_prefix ?? []), usage?.partial ?? false, dur, error],
    );
    return { ran: true, status };
  } finally {
    running = false;
  }
}

/** Tolak pemicu manual terlalu sering (satu hitung berjalan / jeda 60 dtk sejak percobaan terakhir, juga lintas restart). */
export async function manualGate(db: Db): Promise<{ ok: true } | { ok: false; reason: 'running' | 'cooldown'; retry_after_s: number }> {
  if (running) return { ok: false, reason: 'running', retry_after_s: 30 };
  const r = await db.one(`SELECT extract(epoch FROM now() - max(measured_at))::float AS age FROM s3_usage_snapshots`);
  const ageMs = Math.min(r?.age == null ? Infinity : r.age * 1000, Date.now() - lastStartedAt);
  if (ageMs < MANUAL_COOLDOWN_MS) return { ok: false, reason: 'cooldown', retry_after_s: Math.ceil((MANUAL_COOLDOWN_MS - ageMs) / 1000) };
  return { ok: true };
}

const pct = (used: number, quota: number | null) => (quota ? Math.round((used / quota) * 1000) / 10 : null);

/** Bentuk respons per bucket aktif (tanpa rahasia), digabung dari snapshot + status layanan yang memakainya. */
export async function s3Overview(db: Db, deps: { saved?: Target | null; active?: (ServiceStorageStatus | null)[] } = {}): Promise<S3Usage[]> {
  const saved = deps.saved !== undefined ? deps.saved : await savedTarget().catch(() => null);
  const active = deps.active ?? (await Promise.all([fetchActive('catalog'), fetchActive('finance')]));
  // Deduplikasi per endpoint+bucket: catalog & finance yang memakai bucket sama menjadi satu entri.
  const targets = new Map<string, { bucket: string; host: string; services: string[] }>();
  const add = (bucket: string, host: string, svc?: string) => {
    const k = targetKey(host, bucket);
    const e = targets.get(k) ?? { bucket, host, services: [] };
    if (svc && !e.services.includes(svc)) e.services.push(svc);
    targets.set(k, e);
  };
  if (saved) add(saved.bucket, saved.host);
  for (const a of active) if (a && a.driver === 's3' && a.bucket && a.endpoint_host) add(a.bucket, a.endpoint_host, a.service);
  if (!targets.size) return [];
  const rows = await db.query(`SELECT * FROM s3_usage_snapshots WHERE target_key = ANY($1)`, [[...targets.keys()]]);
  const byKey = new Map(rows.map((r) => [r.target_key as string, r]));
  const quotaGb = settings.num('storage.s3_quota_gb');
  const quota = quotaGb > 0 ? quotaGb * GB : null;
  const warn = settings.num('storage.s3_warn_pct');
  return [...targets.entries()].map(([k, t]) => {
    const r = byKey.get(k);
    const used = r ? toNum(r.used_bytes) : 0;
    const usedPct = r?.last_ok_at ? pct(used, quota) : null;
    const base = {
      bucket: t.bucket,
      endpoint_host: t.host,
      services: t.services,
      used_bytes: used,
      objects: r ? toNum(r.objects) : 0,
      by_prefix: (r?.by_prefix ?? []) as PrefixUsage[],
      quota_bytes: quota,
      used_pct: usedPct,
      warn_pct: warn,
      over_warn: usedPct != null && usedPct >= warn,
      measured_at: r ? new Date(r.measured_at).toISOString() : null,
      last_ok_at: r?.last_ok_at ? new Date(r.last_ok_at).toISOString() : null,
      duration_ms: r ? toNum(r.duration_ms) : null,
      partial: !!r?.partial,
      status: (r?.status ?? 'never') as S3UsageStatus,
    };
    return r?.error ? { ...base, error: r.error as string } : base;
  });
}

/** Jumlah byte S3 untuk sampel tren per jam (null = tidak ada hitung sukses / driver local). */
export async function s3UsedBytesForSample(db: Db): Promise<number | null> {
  const saved = await savedTarget().catch(() => null);
  if (!saved) return null;
  const r = await db.one(`SELECT used_bytes FROM s3_usage_snapshots WHERE target_key = $1 AND last_ok_at IS NOT NULL`, [saved.key]);
  return r ? toNum(r.used_bytes) : null;
}

/** Publikasikan gauge (/metrics) dari snapshot tersimpan; dipanggil tiap tick job agar tetap ada setelah restart. */
export function publishS3Metrics(list: S3Usage[]): void {
  for (const s of list) {
    const l = { bucket: s.bucket };
    const ok = s.last_ok_at != null;
    metricSet('rave_s3_used_bytes', 'Pemakaian bucket S3 (jumlah ukuran objek).', l, ok ? s.used_bytes : null);
    metricSet('rave_s3_used_pct', 'Persen pemakaian bucket S3 terhadap kuota (storage.s3_quota_gb); tidak ada bila kuota 0.', l, s.used_pct);
    metricSet('rave_s3_warn_pct', 'Ambang peringatan bucket S3 (storage.s3_warn_pct).', l, s.used_pct == null ? null : s.warn_pct);
    metricSet('rave_s3_usage_status', 'Hasil hitung pemakaian bucket S3 terakhir: 0 ok, 1 list_denied, 2 error.', l, s.status === 'never' ? null : s.status === 'ok' ? 0 : s.status === 'list_denied' ? 1 : 2);
  }
}

/** Job: tiap 10 menit publikasikan metrik; hitung ulang bila sudah lewat interval (`storage.s3_usage_interval_hours`). */
export const s3UsageJob = {
  name: 's3-usage',
  everyMs: 10 * 60_000,
  run: async ({ db, log }: ServiceContext) => {
    const saved = await savedTarget().catch(() => null);
    if (!saved) return;
    const r = await db.one(`SELECT extract(epoch FROM now() - measured_at)::float AS age FROM s3_usage_snapshots WHERE target_key = $1`, [saved.key]);
    const due = !r || r.age >= settings.num('storage.s3_usage_interval_hours') * 3600 - 30;
    if (due) {
      const res = await measureNow(db);
      if (res.ran) log.info({ status: res.status }, 'pemakaian bucket S3 dihitung');
    }
    const list = await s3Overview(db, { saved, active: [] });
    publishS3Metrics(list);
    for (const s of list) if (s.over_warn) log.warn({ bucket: s.bucket, used_pct: s.used_pct, warn_pct: s.warn_pct }, 'pemakaian bucket S3 melewati ambang');
  },
};
