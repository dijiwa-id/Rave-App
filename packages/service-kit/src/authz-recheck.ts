import type { AuthUser } from './auth.js';
import { forbidden, HttpError } from './errors.js';
import { callService } from './helpers.js';

/**
 * #74 — klaim token akses (peran org, KYC) bisa basi sampai TTL token (≤ 15 mnt) setelah dicabut di IAM.
 * Untuk aksi yang TIDAK bisa dibatalkan (tanda tangan kontrak, penarikan dana) klaim itu dibaca ulang dari IAM.
 * Gagal tertutup: IAM tidak terjangkau → 503, aksi tidak dijalankan dengan klaim lama.
 */
export interface FreshAuthz {
  kyc: boolean;
  suspended: boolean;
  orgs: AuthUser['orgs'];
}
type Source = (from: string, userId: string) => Promise<FreshAuthz>;

const iamSource: Source = (from, userId) => callService<FreshAuthz>(from, 'iam', `/internal/users/${encodeURIComponent(userId)}/authz`);
let source: Source = iamSource;

/** Khusus tes: ganti sumber klaim (null = kembali ke IAM). */
export function setAuthzSourceForTests(fn: Source | null) {
  source = fn ?? iamSource;
}

/** Salinan `u` dengan `kyc` & `orgs` terkini dari IAM. Akun ditangguhkan/dihapus → 403. */
export async function freshAuthUser(from: string, u: AuthUser): Promise<AuthUser> {
  if (u.roles.includes('service')) return u;
  let a: FreshAuthz;
  try {
    a = await source(from, u.sub);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw forbidden('Akun tidak ditemukan atau sudah dihapus');
    throw new HttpError(503, 'Service Unavailable', 'Tidak dapat memastikan hak akses terkini; coba lagi sebentar');
  }
  if (a.suspended) throw forbidden('Akun ini ditangguhkan. Hubungi dukungan RAVE.');
  return { ...u, kyc: a.kyc === true, orgs: (a.orgs ?? []).map((o) => ({ ...o, artistId: o.artistId ?? o.artist_id ?? null, artist_id: o.artist_id ?? o.artistId ?? null })) };
}
