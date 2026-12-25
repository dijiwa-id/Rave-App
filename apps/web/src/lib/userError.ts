/**
 * Pesan galat untuk pengguna akhir. Hanya `detail` problem+json dari API (kalimat yang memang ditulis untuk manusia)
 * dan pesan pemeliharaan/modul-mati yang ditampilkan; galat server (5xx), jaringan, dan error tak dikenal diganti teks
 * ramah dari locales — detail teknis cukup di console.
 */
export interface UserErrorTexts {
  generic: string;
  offline: string;
}

interface ApiLike {
  status?: number;
  problem?: { detail?: unknown; type?: unknown };
  message?: string;
}

export function userErrorMessage(error: unknown, t: UserErrorTexts, online = typeof navigator === 'undefined' ? true : navigator.onLine !== false): string {
  if (!online) return t.offline;
  const e = error as ApiLike | null | undefined;
  const status = typeof e?.status === 'number' ? e.status : undefined;
  const detail = typeof e?.problem?.detail === 'string' ? e.problem.detail.trim() : '';
  const type = typeof e?.problem?.type === 'string' ? e.problem.type : '';
  // Pemeliharaan & modul mati (503) memang pesan untuk pengguna — ApiError sudah menyusunnya lewat locales.
  if (status === 503 && (type.endsWith('/maintenance') || type.endsWith('/module-disabled')) && e?.message) return e.message;
  if (status !== undefined && status >= 400 && status < 500 && detail) return detail;
  return t.generic;
}
