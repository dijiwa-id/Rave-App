// Ubah nama artis dari Artist Studio. Aturan (keputusan produk 2026-12-12):
//  - Hanya anggota org ARTIST milik artis itu sendiri dengan peran tulis (OWNER/ADMIN/MEMBER) — bukan VIEWER/FINANCE,
//    bukan manajemen/label yang mengelola artis — DAN akunnya sudah lolos KYC.
//  - Artis belum terverifikasi: langsung berlaku. Artis berlencana terverifikasi: jadi pengajuan yang ditinjau admin (qc.review),
//    supaya lencana tidak bisa dipakai menyamar sebagai artis lain.
//  - Slug TIDAK berubah (tautan/kode share/SEO lama tetap jalan).
import { artistClaims, orgRoleAllows, type AuthUser } from '@rave/service-kit';

export const ARTIST_NAME_MIN = 2;
export const ARTIST_NAME_MAX = 80;

export type RenameBlock = null | 'kyc' | 'role';

/** Rapikan spasi & tolak karakter kontrol/format tak terlihat (zero-width, bidi) yang bisa dipakai meniru nama lain. */
export function normalizeArtistName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return { ok: false, error: 'Nama artis memuat karakter tak terlihat/kontrol' };
  const len = [...name].length;
  if (len < ARTIST_NAME_MIN || len > ARTIST_NAME_MAX) return { ok: false, error: `Nama artis ${ARTIST_NAME_MIN}–${ARTIST_NAME_MAX} karakter` };
  return { ok: true, name };
}

/** Alasan user TIDAK boleh mengubah nama artis ini (null = boleh). Urutan: keanggotaan/peran dulu, lalu KYC. */
export function renameBlock(u: AuthUser | null, artistId: string): RenameBlock {
  // `direct === true` wajib: manajer/label mendapat klaim org ARTIST lewat management_artists (direct=false) — mereka
  // mengelola, bukan anggota artis. Token lama tanpa field ini ditolak (gagal-tertutup; pulih setelah refresh ≤ 15 mnt).
  const own = artistClaims(u, artistId).filter((o) => o.type === 'ARTIST' && o.direct === true && orgRoleAllows(o.role, 'write'));
  if (!own.length) return 'role';
  if (u?.kyc !== true) return 'kyc';
  return null;
}

export const RENAME_BLOCK_MESSAGE: Record<Exclude<RenameBlock, null>, string> = {
  role: 'Hanya anggota org artis ini (OWNER, ADMIN, atau MEMBER) yang dapat mengubah nama artis',
  kyc: 'Verifikasi akun (KYC) wajib sebelum mengubah nama artis',
};
