/** Lencana status penyimpanan per kartu bucket (Infrastruktur → Storage). Fungsi murni — data dari GET /v1/admin/platform/integrations. */

export interface StorageActive {
  driver: 'local' | 's3';
  fallback_reason?: string;
  bucket?: string;
  endpoint_host?: string;
}
export interface StorageIntegration {
  active: Record<string, StorageActive | null>;
  pending_restart: boolean | null;
  last_test: { ok: boolean } | null;
}

export type StorageBadgeKind = 's3_ok' | 's3_restart' | 's3_untested' | 'fallback' | 'local' | 'local_fixed' | 'unknown';
export interface StorageBadgeInfo {
  kind: StorageBadgeKind;
  bucket?: string;
  endpoint_host?: string;
}

/** Layanan pemilik tiap folder; null = selalu disk lokal (tidak ikut S3). `invoices` dipakai finance. */
const OWNER: Record<string, string | null> = { uploads: 'catalog', media: 'catalog', invoices: 'finance', backups: null, branding: null, contracts: null, live: null };
export const storageOwner = (bucket: string): string | null => (bucket in OWNER ? OWNER[bucket]! : null);

export function storageBadge(bucket: string, info: StorageIntegration | undefined | null): StorageBadgeInfo {
  const svc = storageOwner(bucket);
  if (!svc) return { kind: 'local_fixed' };
  const a = info?.active[svc];
  if (!info || !a) return { kind: 'unknown' };
  if (a.fallback_reason) return { kind: 'fallback' };
  if (a.driver !== 's3') return { kind: 'local' };
  const where = { bucket: a.bucket, endpoint_host: a.endpoint_host };
  if (info.pending_restart === null) return { kind: 'unknown', ...where };
  if (info.pending_restart) return { kind: 's3_restart', ...where };
  return { kind: info.last_test?.ok ? 's3_ok' : 's3_untested', ...where };
}
