/**
 * Format tanggal rilis yang aman terhadap data kosong/tak valid (mis. `release_date` null dari API): tidak pernah
 * menghasilkan "Invalid Date" atau "undefined" di UI.
 */
const parse = (v: string | null | undefined): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Tahun rilis ("2024") atau '' bila tanggal kosong/tak valid. Membaca 4 digit awal bila berbentuk ISO. */
export function releaseYear(v: string | null | undefined): string {
  if (!v) return '';
  const m = /^(\d{4})-/.exec(v);
  if (m) return m[1];
  const d = parse(v);
  return d ? String(d.getUTCFullYear()) : '';
}

/** Tanggal panjang sesuai lokal, atau '' bila kosong/tak valid. */
export function releaseDateLong(v: string | null | undefined, locale: string): string {
  const d = parse(v);
  return d ? d.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' }) : '';
}

/** Gabungkan bagian subjudul dengan pemisah " · ", melewati bagian kosong (tidak ada pemisah menggantung). */
export function joinMeta(...parts: (string | null | undefined | false)[]): string {
  return parts.filter((p): p is string => !!p).join(' · ');
}
