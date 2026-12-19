import { callService } from './helpers.js';
import { forbidden } from './errors.js';
import { settings } from './settings.js';
const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/**
 * Gerbang aksi berbayar (Legal S&K): bila `legal.terms_version` terisi, pengguna harus sudah menyetujui versi itu.
 * Versi kosong → tidak ada efek sama sekali (tidak ada panggilan jaringan). Aturan ditegakkan di service pemilik
 * aksi (bukan gateway). Cek ke iam lewat `/internal/users/:id/terms`; hanya hasil "sudah setuju" yang di-cache
 * (TTL pendek) agar persetujuan baru langsung berlaku. iam tak terjangkau → gagal tertutup (502/504).
 */
export const TERMS_NOT_ACCEPTED = 'TERMS_NOT_ACCEPTED';
const TTL_MS = 60_000;
const MAX_CACHE = 5000;
const accepted = new Map<string, { version: string; at: number }>();
const inflight = new Map<string, Promise<TermsStatus>>();

export type TermsStatus = { terms_version: string | null; accepted_version: string | null; accepted: boolean };
type Fetcher = (from: string, userId: string) => Promise<TermsStatus>;
const defaultFetch: Fetcher = (from, userId) => callService<TermsStatus>(from, 'iam', `/internal/users/${userId}/terms`);

export function resetTermsGuardCache() {
  accepted.clear();
  inflight.clear();
}

/** Simpan hasil "setuju"; saat penuh, buang entri kedaluwarsa lalu entri tertua (Map menjaga urutan sisip). */
function remember(sub: string, version: string) {
  accepted.delete(sub);
  if (accepted.size >= MAX_CACHE) {
    const now = Date.now();
    for (const [k, v] of accepted) if (now - v.at >= TTL_MS) accepted.delete(k);
    while (accepted.size >= MAX_CACHE) accepted.delete(accepted.keys().next().value as string);
  }
  accepted.set(sub, { version, at: Date.now() });
}

export async function requireTermsAccepted(
  from: string,
  user: { sub: string; roles?: string[] } | null | undefined,
  fetcher: Fetcher = defaultFetch,
): Promise<void> {
  const version = String(settings.get('legal.terms_version') ?? '').trim();
  if (!version) return;
  if (!user || !isUuid(user.sub) || user.roles?.includes('service')) return; // aktor mesin: bukan pihak yang menyetujui
  const hit = accepted.get(user.sub);
  if (hit && hit.version === version && Date.now() - hit.at < TTL_MS) return;
  // Single-flight per pengguna: permintaan paralel (cold cache, penjualan serbu) berbagi satu panggilan ke iam.
  // Galat tidak di-cache; entri inflight dibuang saat selesai sehingga permintaan berikutnya mencoba lagi.
  let p = inflight.get(user.sub);
  if (!p) {
    p = fetcher(from, user.sub).finally(() => inflight.delete(user.sub));
    inflight.set(user.sub, p);
  }
  const st = await p;
  // iam sudah mengosongkan versi (replika lokal belum menerima perubahan): tidak ada kewajiban → lolos, tanpa cache.
  if (st.accepted && !(st.terms_version ?? '').trim()) return;
  // Versi otoritatif = versi di iam bila ada (replika bisa sesaat berbeda setelah Super Admin menaikkan versi).
  const required = (st.terms_version ?? '').trim() || version;
  if (st.accepted && st.accepted_version === required) {
    remember(user.sub, required);
    return;
  }
  accepted.delete(user.sub);
  throw Object.assign(forbidden('Setujui Syarat & Ketentuan versi terbaru sebelum melakukan transaksi'), { extra: { code: TERMS_NOT_ACCEPTED, terms_version: required } });
}
