/**
 * Gerbang render dasbor: tampilkan kerangka sampai data inti (dan peringatan) siap, lalu render sekaligus agar
 * peringatan tidak menyisip di atas grid dan menggeser tata letak (CLS).
 *
 * - `top`    : peringatan sudah siap saat render pertama → tampil di atas, tanpa pergeseran.
 * - `bottom` : peringatan terlambat (melewati `alertWaitMs`) → konten dirender dulu, peringatan (bila ada) di bawah grid.
 * - `null`   : masih memuat → tampilkan kerangka.
 * `coreMaxMs` membatasi penantian bila query inti macet.
 */
export type AlertPlacement = 'top' | 'bottom' | null;

export const ALERT_WAIT_MS = 1500;
export const CORE_MAX_MS = 4000;

export function decideAlertPlacement(i: { coreSettled: boolean; alertsSettled: boolean; elapsedMs: number; alertWaitMs?: number; coreMaxMs?: number }): AlertPlacement {
  const alertWait = i.alertWaitMs ?? ALERT_WAIT_MS;
  const coreMax = i.coreMaxMs ?? CORE_MAX_MS;
  if (i.alertsSettled && (i.coreSettled || i.elapsedMs >= coreMax)) return 'top';
  if (i.elapsedMs >= coreMax) return 'bottom';
  if (i.coreSettled && i.elapsedMs >= alertWait) return 'bottom';
  return null;
}
