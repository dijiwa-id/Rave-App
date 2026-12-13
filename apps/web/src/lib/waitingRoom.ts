import { ApiError } from '@/lib/api';
import type { QueueState } from '@/lib/types';

/** Jeda minimum antar polling antrean (detik) — melindungi gateway dari polling rapat. */
export const MIN_POLL_S = 3;

/** retry_after_s dari API → jeda polling (ms), minimal {@link MIN_POLL_S}; nilai tak valid memakai minimum. */
export function pollDelayMs(retryAfterS: number | null | undefined): number {
  const s = typeof retryAfterS === 'number' && Number.isFinite(retryAfterS) ? retryAfterS : 0;
  return Math.max(MIN_POLL_S, s) * 1000;
}

/** Order ditolak karena event sedang memakai waiting room (409 problem+json `code: WAITING_ROOM`). */
export function isWaitingRoomError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.problem.code === 'WAITING_ROOM';
}

/** Status yang masih perlu polling. */
export const isPolling = (s: QueueState['status'] | undefined) => s === 'waiting';

/** Milidetik sampai jendela beli berakhir (0 bila lewat / tidak ada). */
export function admittedLeftMs(q: Pick<QueueState, 'admitted_until'> | null | undefined, now = Date.now()): number {
  if (!q?.admitted_until) return 0;
  const t = new Date(q.admitted_until).getTime();
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}
