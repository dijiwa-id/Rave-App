import { callService, unprocessable, z } from '@rave/service-kit';

/** Path poster unggahan platform: `/v1/catalog/media/<uuid>.<ext>` — tanpa query, fragment, atau traversal. */
const MEDIA_PREFIX = '/v1/catalog/media/';
const MEDIA_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}\.[A-Za-z0-9]{1,8}$/;

export function platformPosterName(url: string): string | null {
  if (!url.startsWith(MEDIA_PREFIX)) return null;
  const name = url.slice(MEDIA_PREFIX.length);
  return MEDIA_NAME.test(name) ? name : null;
}

function isExternalHttps(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** poster_url: URL https eksternal ATAU path platform `/v1/catalog/media/<name>` (diverifikasi di handler). */
export const posterUrl = z
  .string()
  .max(500)
  .refine((v) => platformPosterName(v) !== null || isExternalHttps(v), {
    message: 'poster_url harus URL https atau berkas unggahan platform (/v1/catalog/media/<nama>)',
  })
  .nullable()
  .optional();

/** Host Google Maps yang diizinkan; `pathPrefix` = path harus diawali itu (domain google.com dipakai banyak layanan lain). */
const MAPS_HOSTS: Record<string, string | null> = {
  'google.com': '/maps',
  'www.google.com': '/maps',
  'maps.google.com': null,
  'maps.app.goo.gl': null,
  'goo.gl': '/maps',
};

export function isMapsUrl(v: string) {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const prefix = MAPS_HOSTS[u.hostname.toLowerCase()];
  if (prefix === undefined) return false;
  return prefix === null || u.pathname === prefix || u.pathname.startsWith(prefix + '/');
}

/** maps_url: string kosong → null; selain itu https + host Google Maps, maks 500 karakter. */
export const mapsUrl = z
  .string()
  .trim()
  .max(500)
  .transform((v) => (v === '' ? null : v))
  .refine((v) => v === null || isMapsUrl(v), { message: 'maps_url harus tautan Google Maps https (google.com/maps, maps.google.com, maps.app.goo.gl, goo.gl/maps)' })
  // Simpan bentuk kanonik hasil parser yang sama dengan validasi (tab/newline dibuang, host lowercase) agar yang dirender = yang divalidasi.
  .transform((v) => (v === null ? null : new URL(v).href))
  .nullable()
  .optional();

/**
 * Poster unggahan platform harus ada, selesai diunggah, berpurpose 'event', dan milik org promotor event
 * (atau diunggah pengguna yang sama). URL eksternal tidak diperiksa. Panggilan HTTP dilakukan di luar transaksi DB.
 */
export async function assertPosterUsable(url: string | null | undefined, ctx: { orgId: string; userId: string }): Promise<string | null | undefined> {
  if (!url) return url;
  const name = platformPosterName(url);
  if (!name) return url; // https eksternal (sudah divalidasi skema)
  let f: { name: string; purpose: string; user_id: string | null; org_id: string | null; completed: boolean } | null;
  try {
    f = await callService('ticketing', 'catalog', `/internal/uploads/by-name/${encodeURIComponent(name)}`);
  } catch (e: any) {
    if (e?.status === 404) f = null;
    else throw e;
  }
  if (!f) throw unprocessable('Poster tidak ditemukan. Unggah ulang gambar poster.', { code: 'POSTER_NOT_FOUND', errors: [{ path: 'poster_url', message: 'Berkas poster tidak ditemukan' }] });
  if (!f.completed) throw unprocessable('Unggahan poster belum selesai.', { code: 'POSTER_INCOMPLETE', errors: [{ path: 'poster_url', message: 'Unggahan poster belum selesai' }] });
  if (f.purpose !== 'event') throw unprocessable('Berkas ini bukan poster event.', { code: 'POSTER_WRONG_PURPOSE', errors: [{ path: 'poster_url', message: 'Berkas bukan unggahan untuk event' }] });
  // Poster event terikat ke org pengunggahnya; unggahan lama tanpa org_id → harus pengunggah yang sama.
  if (f.org_id ? f.org_id !== ctx.orgId : f.user_id !== ctx.userId)
    throw unprocessable('Poster bukan milik organisasi Anda.', { code: 'POSTER_FORBIDDEN', errors: [{ path: 'poster_url', message: 'Poster bukan milik organisasi ini' }] });
  // Nama tersimpan di catalog bisa berbeda dari nama unggahan (gambar dipadatkan → .webp). Simpan nama kanonik agar
  // referensi retensi (/internal/media/references) menunjuk berkas yang benar-benar ada dan poster tidak tersapu sebagai yatim.
  const stored = platformPosterName(`${MEDIA_PREFIX}${f.name ?? ''}`);
  return stored ? `${MEDIA_PREFIX}${stored}` : url;
}

/** Penjualan per kategori tidak boleh berakhir setelah event dimulai. Galat 422 dengan path field (`ticket_types.N.sale_ends_at`). */
export function assertSaleWindows(startsAt: string | Date, types: { sale_ends_at?: string | Date | null }[]) {
  const start = new Date(startsAt).getTime();
  const errors: { path: string; message: string }[] = [];
  types.forEach((t, i) => {
    if (t.sale_ends_at && new Date(t.sale_ends_at).getTime() > start)
      errors.push({ path: `ticket_types.${i}.sale_ends_at`, message: 'Penjualan tidak boleh berakhir setelah event dimulai' });
  });
  if (errors.length) throw unprocessable(errors[0].message, { code: 'SALE_AFTER_EVENT_START', errors });
}
