// Kualitas `auto` mengikuti kondisi jaringan (audit audio 2026-12-21, P1-3a).
// Network Information API (`navigator.connection`) hanya ada di browser berbasis Chromium; tanpa API → perilaku lama
// (`auto` dikirim apa adanya, server memilih Normal/AAC 160). Hanya pernah MENURUNKAN ke Hemat (AAC 64), tidak pernah memilih
// di atas Normal — plafon tier tetap ditegakkan server (resolvePlayback).
import type { Quality } from '@/stores/player';

/** Bagian Network Information API yang dipakai. */
export interface NetInfo {
  effectiveType?: string;
  saveData?: boolean;
  /** Perkiraan bandwidth (Mbps), dibulatkan browser. */
  downlink?: number;
}

/** Di bawah ini (Mbps) AAC 160 rawan tersendat; AAC 64 masih lancar. */
export const LOW_DOWNLINK_MBPS = 0.5;

/** Kualitas yang dikirim ke server untuk pilihan pengguna `q`, mempertimbangkan jaringan saat ini. */
export function requestQuality(q: Quality, net: NetInfo | null | undefined = currentNet()): Quality {
  if (q !== 'auto' || !net) return q;
  if (net.saveData) return 'low';
  if (net.effectiveType === 'slow-2g' || net.effectiveType === '2g') return 'low';
  if (typeof net.downlink === 'number' && net.downlink > 0 && net.downlink < LOW_DOWNLINK_MBPS) return 'low';
  return 'auto';
}

function currentNet(): NetInfo | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as Navigator & { connection?: NetInfo }).connection ?? null;
}
