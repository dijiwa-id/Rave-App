/** Logika murni formulir event promotor: waktu WIB, validasi, pemetaan galat server, Google Maps, poster. */

// ------------------------------------------------------------ Waktu WIB (Asia/Jakarta, UTC+7, tanpa DST)

const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** Nilai input datetime-local (dianggap WIB) → ISO UTC. Tidak bergantung zona browser. Tidak valid → undefined. */
export function wibToIso(local: string | null | undefined): string | undefined {
  if (!local || !LOCAL_RE.test(local)) return undefined;
  const t = new Date(`${local}:00+07:00`);
  return Number.isNaN(t.getTime()) ? undefined : t.toISOString();
}

/** ISO → nilai input datetime-local dalam WIB ('' bila kosong/tidak valid). */
export function isoToWib(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? '' : new Date(t + 7 * 3600_000).toISOString().slice(0, 16);
}

/** Bandingkan dua nilai datetime-local (sama-sama WIB) — milidetik, NaN bila salah satu tidak valid. */
const ms = (local: string) => {
  const iso = wibToIso(local);
  return iso ? new Date(iso).getTime() : NaN;
};

// ------------------------------------------------------------ Google Maps

/** Tautan Google Maps https yang diterima: google.com/maps, maps.google.com, maps.app.goo.gl, goo.gl/maps. */
export function isGoogleMapsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'google.com' || h === 'www.google.com') return u.pathname === '/maps' || u.pathname.startsWith('/maps/');
  if (h === 'maps.google.com') return true;
  if (h === 'maps.app.goo.gl') return u.pathname.length > 1;
  if (h === 'goo.gl') return u.pathname === '/maps' || u.pathname.startsWith('/maps/');
  return false;
}

/** Tautan peta untuk fan: `maps_url` bila ada, selain itu pencarian venue + kota. */
export function mapsLink(e: { maps_url?: string | null; venue_name: string; city: string }): string {
  if (e.maps_url && isGoogleMapsUrl(e.maps_url)) return e.maps_url.trim();
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${e.venue_name}, ${e.city}`)}`;
}

// ------------------------------------------------------------ Poster

export const POSTER_MAX_MB = 8;
export const POSTER_MIN_PX = 600;

export type PosterIssue = 'type' | 'size' | 'empty' | 'small';

/** Cek berkas poster (ekstensi JPG/PNG, ≤ 8 MB). */
export function posterFileIssue(file: { name: string; size: number }): Exclude<PosterIssue, 'small'> | null {
  if (!/\.(jpe?g|png)$/i.test(file.name)) return 'type';
  if (!file.size) return 'empty';
  if (file.size > POSTER_MAX_MB * 1024 * 1024) return 'size';
  return null;
}

/** Dimensi: < 600 px di sisi mana pun = galat; rasio ≠ 1:1 (toleransi 2%) = peringatan saja. */
export function posterDimsCheck(w: number, h: number): { tooSmall: boolean; notSquare: boolean } {
  return { tooSmall: Math.min(w, h) < POSTER_MIN_PX, notSquare: Math.abs(w / h - 1) > 0.02 };
}

// ------------------------------------------------------------ Validasi

export const MAX_PER_ACCOUNT_LIMIT = 20; // selaras services/ticketing (z.number().max(20))

export interface TicketDraft {
  name: string;
  price: number;
  quota: number;
  max_per_account: number;
  sale_starts_at: string;
  sale_ends_at: string;
  presale: boolean;
}
export interface EventDraft {
  title: string;
  city: string;
  venue_name: string;
  venue_address: string;
  maps_url: string;
  starts_at: string;
  ends_at: string;
  poster_url: string;
  artist_ids: string[];
}
export type ErrorCode =
  | 'titleShort'
  | 'cityShort'
  | 'venueShort'
  | 'addressRequired'
  | 'startsRequired'
  | 'endsRequired'
  | 'endAfterStart'
  | 'mapsInvalid'
  | 'posterInvalid'
  | 'pickArtist'
  | 'ticketName'
  | 'priceInvalid'
  | 'quotaMin'
  | 'maxPerAccount'
  | 'saleEndAfterStart'
  | 'saleEndsBeforeEvent';

/** Path galat dipakai sama dengan path Zod server (`ticket_types.0.price`) agar galat klien & server berbagi satu peta. */
export type FieldErrors = Record<string, ErrorCode>;

/** Poster: https penuh atau hasil unggah platform (`/v1/catalog/media/<nama>`). */
const isPosterUrl = (s: string) => {
  if (/^\/v1\/catalog\/media\/[^/?#\s]+$/.test(s)) return true;
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
};

export function validateEvent(f: EventDraft, tickets: TicketDraft[] | null, o: { requireAddress: boolean; requireArtist: boolean }): FieldErrors {
  const e: FieldErrors = {};
  if (f.title.trim().length < 3) e.title = 'titleShort';
  if (f.city.trim().length < 2) e.city = 'cityShort';
  if (f.venue_name.trim().length < 2) e.venue_name = 'venueShort';
  if (o.requireAddress && !f.venue_address.trim()) e.venue_address = 'addressRequired';
  if (f.maps_url.trim() && !isGoogleMapsUrl(f.maps_url)) e.maps_url = 'mapsInvalid';
  if (f.poster_url.trim() && !isPosterUrl(f.poster_url.trim())) e.poster_url = 'posterInvalid';
  if (!wibToIso(f.starts_at)) e.starts_at = 'startsRequired';
  if (!wibToIso(f.ends_at)) e.ends_at = 'endsRequired';
  if (!e.starts_at && !e.ends_at && ms(f.ends_at) <= ms(f.starts_at)) e.ends_at = 'endAfterStart';
  if (o.requireArtist && !f.artist_ids.length) e.artist_ids = 'pickArtist';
  tickets?.forEach((t, i) => {
    const p = `ticket_types.${i}`;
    if (!t.name.trim()) e[`${p}.name`] = 'ticketName';
    if (!Number.isInteger(t.price) || t.price < 0) e[`${p}.price`] = 'priceInvalid';
    if (!Number.isInteger(t.quota) || t.quota < 1) e[`${p}.quota`] = 'quotaMin';
    if (!Number.isInteger(t.max_per_account) || t.max_per_account < 1 || t.max_per_account > MAX_PER_ACCOUNT_LIMIT) e[`${p}.max_per_account`] = 'maxPerAccount';
    if (t.sale_starts_at && t.sale_ends_at && ms(t.sale_ends_at) <= ms(t.sale_starts_at)) e[`${p}.sale_ends_at`] = 'saleEndAfterStart';
    else if (t.sale_ends_at && !e.starts_at && ms(t.sale_ends_at) > ms(f.starts_at)) e[`${p}.sale_ends_at`] = 'saleEndsBeforeEvent';
  });
  return e;
}

// ------------------------------------------------------------ Galat server → field

/** Normalisasi path Zod: `ticket_types[0].price` / `ticket_types/0/price` → `ticket_types.0.price`. */
export const normPath = (p: string) => p.replace(/\[(\d+)\]/g, '.$1').replace(/\//g, '.').replace(/^\.+|\.+$/g, '');

/** Pisahkan galat 400/422 server (`problem.errors`) per field; yang tak punya path masuk `general`. */
export function mapServerErrors(err: unknown): { fields: Record<string, string>; general: string | null } {
  const problem = (err as { problem?: { errors?: { path?: string; message: string }[]; detail?: string; title?: string } })?.problem;
  const fields: Record<string, string> = {};
  for (const x of problem?.errors ?? []) {
    const p = x.path ? normPath(x.path) : '';
    if (p) fields[p] ??= x.message;
  }
  if (Object.keys(fields).length) return { fields, general: null };
  return { fields, general: (err as Error)?.message ?? null };
}
