import type { S3Usage } from './types';

export type CapacityView = 'never' | 'denied' | 'error' | 'ok';

/** Menentukan tampilan kartu kapasitas dari status API; angka lama tetap tampil bila ada hitung sukses sebelumnya. */
export function capacityView(u: Pick<S3Usage, 'status'>): CapacityView {
  return u.status === 'list_denied' ? 'denied' : u.status === 'ok' ? 'ok' : u.status;
}

/** Ada angka yang layak ditampilkan (hitung sukses pernah terjadi). */
export const hasNumbers = (u: Pick<S3Usage, 'last_ok_at' | 'status'>) => u.status === 'ok' || u.last_ok_at != null;

/** Pesan galat refresh: 409 = bukan S3, 429 = jeda/masih berjalan (detik dari `retry_after_s`). */
export function refreshOutcome(status: number, problem: Record<string, unknown>): { kind: 'notS3' } | { kind: 'wait'; seconds: number | null } | { kind: 'other' } {
  if (status === 409) return { kind: 'notS3' };
  if (status === 429) {
    const s = Number(problem.retry_after_s ?? problem.retry_after);
    return { kind: 'wait', seconds: Number.isFinite(s) && s > 0 ? Math.ceil(s) : null };
  }
  return { kind: 'other' };
}

/** Prefiks tampil: hilangkan nol-objek agar daftar ringkas; urut terbesar dulu. */
export const visiblePrefixes = (u: Pick<S3Usage, 'by_prefix'>) => u.by_prefix.filter((p) => p.objects > 0 || p.bytes > 0).sort((a, b) => b.bytes - a.bytes);
