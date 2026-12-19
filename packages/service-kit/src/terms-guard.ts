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

export type TermsStatus = { terms_version: string | null; accepted_version: string | null; accepted: boolean };
type Fetcher = (from: string, userId: string) => Promise<TermsStatus>;
const defaultFetch: Fetcher = (from, userId) => callService<TermsStatus>(from, 'iam', `/internal/users/${userId}/terms`);

export function resetTermsGuardCache() {
  accepted.clear();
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
  const st = await fetcher(from, user.sub);
  // Versi otoritatif = versi di iam bila ada (replika bisa sesaat berbeda setelah Super Admin menaikkan versi).
  const required = (st.terms_version ?? '').trim() || version;
  if (st.accepted && st.accepted_version === required) {
    if (accepted.size >= MAX_CACHE) accepted.clear();
    accepted.set(user.sub, { version: required, at: Date.now() });
    return;
  }
  accepted.delete(user.sub);
  throw Object.assign(forbidden('Setujui Syarat & Ketentuan versi terbaru sebelum melakukan transaksi'), { extra: { code: TERMS_NOT_ACCEPTED, terms_version: required } });
}
