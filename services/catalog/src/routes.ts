import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { type ArtistAction, forbidden, HttpError, isPublicMediaFile, canActForArtist, checkMediaSig, mediaClass, metricInc, notFound, reqLocale, z, type AuthUser, type ServiceContext } from '@rave/service-kit';
import { ARTIST_SUMMARY_COLS, EPISODE_COLS, EPISODE_VISIBLE, RELEASE_SUMMARY_SELECT, SHOW_COLS, SHOW_VISIBLE, TRACK_SELECT, isUuid, releaseFull } from './queries.js';
import { ensureLocal, isKnownMissing, markMissing, MIME, store, UPLOAD_DIR, UPLOADS_PREFIX } from './storage.js';
import { demoArtFile, QueueFullError } from './demo-art.js';
import { DEMO_AUDIO_RE, demoAudioBuffer } from './demo-audio.js';
import { DEFAULT_MAX_WIDTH, imageVariant, isRasterImage, shouldOptimize, snapWidth } from './image-variants.js';
import { GENRES } from '@rave/domain';

const GENRE_META = new Map(GENRES.map((g) => [g.id, g]));

export function canManageArtist(u: AuthUser | null, artistId: string, action: ArtistAction) {
  // Admin back office tidak mengelola karya artis (audit go-live A1); moderasi lewat /v1/admin/* (qc.review).
  // Matriks peran pusat (#46): baca = semua peran org; tulis = OWNER/ADMIN/MEMBER.
  return !!u?.roles.includes('service') || canActForArtist(u, artistId, action);
}

/**
 * Keputusan berdampak ke pendengar (mis. izin unduhan offline yang mencabut lisensi semua pendengar): hanya OWNER/ADMIN
 * org artis itu — termasuk anggota manajemen yang diberi akses artis (klaim ADMIN). VIEWER/FINANCE/MEMBER tidak boleh.
 */
export function canAdminArtist(u: AuthUser | null, artistId: string) {
  if (u?.roles.includes('service')) return true;
  return !!u?.orgs.some((o) => (o.artistId ?? o.artist_id) === artistId && (o.role === 'OWNER' || o.role === 'ADMIN'));
}

const media = {
  release: (r: any) => ({ id: r.id, kind: 'release', title: r.title, subtitle: `${r.type === 'SINGLE' ? 'Single' : r.type} • ${r.artist_name}`, image_url: r.cover_url, href: `/app/album/${r.id}` }),
  artist: (a: any) => ({ id: a.id, kind: 'artist', title: a.name, subtitle: 'Artis', image_url: a.image_url, href: `/app/artist/${a.slug}` }),
  show: (s: any) => ({ id: s.id, kind: 'show', title: s.title, subtitle: s.publisher, image_url: s.cover_url, href: `/app/show/${s.id}` }),
  episode: (e: any) => ({ id: e.id, kind: 'episode', title: e.title, subtitle: e.show_title, image_url: e.cover_url, href: `/app/episode/${e.id}` }),
};

export async function publicRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const LIVE = `r.status = 'LIVE'`;

  // ---------- Beranda (REQ-STR-07) ----------
  app.get('/v1/catalog/home', async (req) => {
    const q = req.query as { city?: string };
    const city = q.city || req.user?.city || null;
    const [newReleases, popular, local, shows, episodes] = await Promise.all([
      db.query(
        `SELECT r.id, r.title, r.type, r.cover_url, a.name AS artist_name FROM releases r JOIN artists a ON a.id = r.artist_id
         WHERE ${LIVE} ORDER BY r.release_date DESC, r.created_at DESC LIMIT 10`,
      ),
      db.query(`SELECT id, slug, name, image_url FROM artists ORDER BY monthly_listeners DESC LIMIT 10`),
      city
        ? db.query(`SELECT id, slug, name, image_url FROM artists WHERE lower(city) = lower($1) ORDER BY monthly_listeners DESC LIMIT 10`, [city])
        : Promise.resolve([]),
      db.query(`SELECT s.id, s.title, s.publisher, s.cover_url FROM shows s WHERE ${SHOW_VISIBLE} ORDER BY s.kind, s.created_at LIMIT 10`),
      db.query(
        `SELECT e.id, e.title, coalesce(e.cover_url, s.cover_url) AS cover_url, s.title AS show_title
         FROM episodes e JOIN shows s ON s.id = e.show_id WHERE ${EPISODE_VISIBLE} ORDER BY e.published_at DESC LIMIT 10`,
      ),
    ]);
    const quick = [
      ...newReleases.slice(0, 3).map(media.release),
      ...popular.slice(0, 2).map(media.artist),
      ...shows.slice(0, 1).map(media.show),
    ];
    // Judul section mengikuti bahasa permintaan (Accept-Language dari web).
    const en = reqLocale(req) === 'en';
    const sections = [
      { id: 'new-releases', title: en ? 'New Releases' : 'Rilis Baru', kind: 'releases', items: newReleases.map(media.release) },
      ...(local.length ? [{ id: 'local', title: en ? `Indie in Your City: ${city}` : `Indie Kotamu: ${city}`, kind: 'artists', items: local.map(media.artist) }] : []),
      { id: 'popular-artists', title: en ? 'Popular Artists' : 'Artis Populer', kind: 'artists', items: popular.map(media.artist) },
      { id: 'shows', title: en ? 'Featured Podcasts & Stories' : 'Podcast & Cerita Pilihan', kind: 'shows', items: shows.map(media.show) },
      { id: 'episodes', title: en ? 'Episodes for You' : 'Episode Untukmu', kind: 'episodes', items: episodes.map(media.episode) },
    ];
    const fix = <T extends { kind: string; subtitle: string }>(m: T): T => (en && m.kind === 'artist' ? { ...m, subtitle: 'Artist' } : m);
    return { quick_picks: quick.map(fix), sections: sections.map((sec) => ({ ...sec, items: sec.items.map(fix) })) };
  });

  // ---------- Browse (mockup Spotify 2) ----------
  app.get('/v1/catalog/browse', async () => ({
    data: await db.query(`SELECT id, name, color, image_url, href FROM categories ORDER BY position`),
  }));

  /** Tambahan (aditif): isi kategori — artis, rilis & lagu berdasar genre kategori. */
  app.get('/v1/catalog/browse/:id', async (req) => {
    const { id } = req.params as { id: string };
    const cat = await db.one(`SELECT id, name, color, image_url, href, genres FROM categories WHERE id = $1`, [id]);
    if (!cat) throw notFound('Kategori');
    const g: string[] = cat.genres ?? [];
    const [artists, releases, tracks] = await Promise.all([
      db.query(`SELECT ${ARTIST_SUMMARY_COLS} FROM artists a WHERE $1::text[] = '{}' OR a.genres && $1 ORDER BY a.monthly_listeners DESC LIMIT 20`, [g]),
      db.query(`${RELEASE_SUMMARY_SELECT} WHERE ${LIVE} AND ($1::text[] = '{}' OR r.genre = ANY($1) OR a.genres && $1) ORDER BY r.release_date DESC LIMIT 20`, [g]),
      db.query(`${TRACK_SELECT} WHERE ${LIVE} AND ($1::text[] = '{}' OR a.genres && $1) ORDER BY t.play_count DESC LIMIT 30`, [g]),
    ]);
    delete cat.genres;
    return { category: cat, artists, releases, tracks };
  });

  // Rumpun & penanda "populer" dari taksonomi bersama (@rave/domain) — klien dapat menampilkan genre populer lebih dulu.
  // Genre di DB yang tidak ada di taksonomi (dibuat manual) tetap tampil dengan group 'other'.
  app.get('/v1/catalog/genres', async (_req, reply) => {
    const rows = await db.query<{ id: string; name: string }>(`SELECT id, name FROM genres ORDER BY name`);
    reply.header('cache-control', 'public, max-age=300, stale-while-revalidate=3600');
    return { data: rows.map((g) => ({ ...g, group: GENRE_META.get(g.id)?.group ?? 'other', popular: !!GENRE_META.get(g.id)?.popular })) };
  });

  // ---------- Pencarian toleran typo (REQ-STR-05) ----------
  app.get('/v1/catalog/search', async (req) => {
    const q = z.object({ q: z.string().trim().min(1).max(100), type: z.string().optional() }).parse(req.query);
    const term = q.q;
    const want = (t: string) => !q.type || q.type.split(',').includes(t);
    const match = (col: string) => `(${col} ILIKE '%' || $1 || '%' OR $1 <% ${col} OR ${col} % $1)`;
    const score = (col: string) => `greatest(similarity(${col}, $1), word_similarity($1, ${col}))`;
    const [artists, tracks, releases, shows, episodes] = await Promise.all([
      want('artist')
        ? db.query(`SELECT ${ARTIST_SUMMARY_COLS} FROM artists a WHERE ${match('a.name')} ORDER BY ${score('a.name')} DESC, a.monthly_listeners DESC LIMIT 10`, [term])
        : [],
      want('track')
        ? db.query(
            // Kandidat per kolom lebih dulu (masing-masing memakai indeks trigramnya, dibatasi), baru digabung & diurutkan —
            // OR lintas tabel hasil join tidak bisa memakai indeks dan memindai semua lagu LIVE per ketikan.
            `WITH cand AS (
               (SELECT t.id FROM tracks t WHERE ${match('t.title')} LIMIT 200)
               UNION
               (SELECT t.id FROM tracks t WHERE t.artist_id IN (SELECT a2.id FROM artists a2 WHERE ${match('a2.name')} LIMIT 50) LIMIT 200)
               UNION
               (SELECT l.track_id FROM lyrics l WHERE l.plain ILIKE '%' || $1 || '%' LIMIT 200)
             )
             ${TRACK_SELECT.trim()} LEFT JOIN lyrics ly ON ly.track_id = t.id
             WHERE t.id IN (SELECT id FROM cand) AND ${LIVE}
             ORDER BY greatest(${score('t.title')}, ${score('a.name')} * 0.8, CASE WHEN ly.plain ILIKE '%' || $1 || '%' THEN 0.5 ELSE 0 END) DESC, t.play_count DESC
             LIMIT 20`,
            [term],
          )
        : [],
      want('release')
        ? db.query(`${RELEASE_SUMMARY_SELECT} WHERE ${LIVE} AND (${match('r.title')} OR ${match('a.name')}) ORDER BY greatest(${score('r.title')}, ${score('a.name')}) DESC LIMIT 10`, [term])
        : [],
      want('show') ? db.query(`SELECT ${SHOW_COLS} FROM shows s WHERE ${SHOW_VISIBLE} AND (${match('s.title')} OR ${match('s.publisher')}) ORDER BY ${score('s.title')} DESC LIMIT 10`, [term]) : [],
      want('episode') ? db.query(`SELECT ${EPISODE_COLS} FROM episodes e WHERE ${EPISODE_VISIBLE} AND ${match('e.title')} ORDER BY ${score('e.title')} DESC LIMIT 10`, [term]) : [],
    ]);
    return { artists, tracks, releases, shows, episodes };
  });

  // ---------- Artis ----------
  app.get('/v1/catalog/artists', async (req) => {
    const q = req.query as { genre?: string; city?: string; ids?: string };
    const ids = q.ids ? q.ids.split(',').filter(isUuid).slice(0, 100) : null;
    const data = await db.query(
      `SELECT ${ARTIST_SUMMARY_COLS} FROM artists a
       WHERE ($1::text IS NULL OR $1 = ANY(a.genres)) AND ($2::text IS NULL OR lower(a.city) = lower($2)) AND ($3::uuid[] IS NULL OR a.id = ANY($3))
       ORDER BY a.monthly_listeners DESC LIMIT 100`,
      [q.genre ?? null, q.city ?? null, ids],
    );
    return { data };
  });

  app.get('/v1/catalog/artists/:idOrSlug', async (req) => {
    const { idOrSlug } = req.params as { idOrSlug: string };
    const a = await db.one(
      `SELECT ${ARTIST_SUMMARY_COLS}, a.bio, a.cover_url, a.followers, a.org_id, a.links FROM artists a WHERE ${isUuid(idOrSlug) ? 'a.id' : 'a.slug'} = $1`,
      [idOrSlug],
    );
    if (!a) throw notFound('Artis');
    [a.top_tracks, a.releases] = await Promise.all([
      db.query(`${TRACK_SELECT} WHERE ${LIVE} AND t.artist_id = $1 ORDER BY t.play_count DESC, t.track_number LIMIT 10`, [a.id]),
      db.query(`${RELEASE_SUMMARY_SELECT} WHERE ${LIVE} AND r.artist_id = $1 ORDER BY r.release_date DESC LIMIT 100`, [a.id]),
    ]);
    return a;
  });

  // ---------- Rilis & lagu ----------
  app.get('/v1/catalog/releases/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Rilis');
    const r = await releaseFull(db, id);
    if (!r || (r.status !== 'LIVE' && !canManageArtist(req.user, r.artist_id, 'read'))) throw notFound('Rilis');
    delete r.artist_id;
    return r;
  });

  /** Ringkasan banyak rilis LIVE sekaligus (?ids=a,b,…; maks. 200, urutan dipertahankan) — dipakai tab Album Library. */
  app.get('/v1/catalog/releases', async (req) => {
    const { ids } = req.query as { ids?: string };
    const list = [...new Set((ids ?? '').split(',').filter(isUuid))].slice(0, 200);
    if (!list.length) return { data: [] };
    const rows = await db.query(`${RELEASE_SUMMARY_SELECT} WHERE ${LIVE} AND r.id = ANY($1)`, [list]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return { data: list.map((i) => byId.get(i)).filter(Boolean) };
  });

  app.get('/v1/catalog/tracks', async (req) => {
    const { ids } = req.query as { ids?: string };
    const list = (ids ?? '').split(',').filter(isUuid).slice(0, 200);
    if (!list.length) return { data: [] };
    const rows = await db.query(`${TRACK_SELECT} WHERE ${LIVE} AND t.id = ANY($1)`, [list]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return { data: list.map((i) => byId.get(i)).filter(Boolean) }; // pertahankan urutan permintaan
  });

  app.get('/v1/catalog/tracks/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Lagu');
    const t = await db.one(`${TRACK_SELECT} WHERE t.id = $1 AND ${LIVE}`, [id]);
    if (!t) throw notFound('Lagu');
    return t;
  });

  app.get('/v1/catalog/tracks/:id/lyrics', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Lirik');
    const l = await db.one(
      `SELECT l.synced, l.lines FROM lyrics l JOIN tracks t ON t.id = l.track_id JOIN releases r ON r.id = t.release_id WHERE l.track_id = $1 AND ${LIVE}`,
      [id],
    );
    if (!l) throw notFound('Lirik');
    return l;
  });

  // ---------- Podcast & fiksi ----------
  app.get('/v1/catalog/shows', async (req) => {
    const q = req.query as { kind?: string; category?: string };
    const data = await db.query(
      `SELECT ${SHOW_COLS} FROM shows s WHERE ${SHOW_VISIBLE} AND ($1::text IS NULL OR s.kind = $1) AND ($2::text IS NULL OR s.category = $2) ORDER BY s.created_at`,
      [q.kind ?? null, q.category ?? null],
    );
    return { data };
  });

  app.get('/v1/catalog/shows/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Show');
    const s = await db.one(`SELECT ${SHOW_COLS} FROM shows s WHERE s.id = $1 AND ${SHOW_VISIBLE}`, [id]);
    if (!s) throw notFound('Show');
    s.episodes = await db.query(
      `SELECT ${EPISODE_COLS} FROM episodes e WHERE e.show_id = $1 AND e.status = 'PUBLISHED'
       ORDER BY ${s.kind === 'FICTION' ? 'e.season NULLS FIRST, e.episode_number' : 'e.published_at DESC'}`,
      [id],
    );
    return s;
  });

  app.get('/v1/catalog/episodes/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Episode');
    const e = await db.one(`SELECT ${EPISODE_COLS} FROM episodes e WHERE e.id = $1 AND ${EPISODE_VISIBLE}`, [id]);
    if (!e) throw notFound('Episode');
    e.show = await db.one(`SELECT ${SHOW_COLS} FROM shows s WHERE s.id = $1`, [e.show_id]);
    return e;
  });

  // ---------- Karya demo lokal untuk data seed (pengganti host gambar eksternal) ----------
  app.get('/v1/catalog/demo-art/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    let path: string | null;
    try {
      path = await demoArtFile(file);
    } catch (e) {
      if (!(e instanceof QueueFullError)) throw e;
      // Antrean render penuh (lonjakan permintaan pertama) → minta klien mencoba lagi, jangan antre tanpa batas.
      reply.header('cache-control', 'no-store');
      throw new HttpError(503, 'Service Unavailable', 'Layanan sedang sibuk, coba lagi sebentar', { retry_after_s: 2 });
    }
    if (!path) throw notFound('Gambar');
    reply.header('content-type', 'image/jpeg').header('cache-control', 'public, max-age=31536000, immutable');
    return reply.send(createReadStream(path));
  });

  // ---------- Audio demo lokal untuk data seed (pengganti MP3 pihak ketiga; mendukung Range untuk pratinjau #8) ----------
  app.get('/v1/catalog/demo-audio/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    const m = DEMO_AUDIO_RE.exec(file);
    const buf = m ? demoAudioBuffer(Number(m[1])) : null;
    if (!buf) throw notFound('Media');
    const size = buf.length;
    reply.header('content-type', 'audio/wav').header('accept-ranges', 'bytes').header('cache-control', 'public, max-age=31536000, immutable');
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) return reply.header('content-range', `bytes */${size}`).status(416).send();
      return reply.status(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1).send(buf.subarray(start, end + 1));
    }
    return reply.header('content-length', size).send(buf);
  });

  // ---------- Media hasil upload (dev; produksi: CDN/object storage) ----------
  // Tanpa tanda tangan hanya gambar, audio iklan & (selama streaming.free_rendition_access ≠ enforce) rendisi gratis (AAC 64/160). Master asli (format apa pun) dan rendisi khusus Premium
  // (AAC 320 / FLAC) hanya lewat URL bertanda tangan dari playback / pratinjau Studio (berlaku sementara).
  // Mendukung Range (206) agar seek di berkas lossless besar tidak mengunduh ulang dari awal.
  app.get('/v1/catalog/media/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    if (!/^[\w.-]+$/.test(file)) throw notFound('Media');
    // Gambar upload non-master dipadatkan jadi `<id>.webp` saat upload selesai; klien yang masih memegang URL lama
    // (`<id>.png|jpg` dari POST /v1/studio/uploads) diarahkan ke berkas barunya.
    const has = async (n: string) => {
      if (existsSync(join(UPLOAD_DIR, n))) return true;
      if (!store || isKnownMissing(n)) return false;
      const ok = !!(await store.head(`${UPLOADS_PREFIX}${n}`));
      if (!ok) markMissing(n);
      return ok;
    };
    if (isRasterImage(file) && !file.endsWith('.webp') && !(await has(file))) {
      const alt = `${file.replace(/\.[^.]+$/, '')}.webp`;
      if (await has(alt)) {
        const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        return reply.code(308).header('location', `/v1/catalog/media/${alt}${qs}`).send();
      }
    }
    const signed = !isPublicMediaFile(file);
    const cls = mediaClass(file);
    const q = req.query as { exp?: string; sig?: string };
    const auth = cls === 'image' || cls === 'ad' ? 'public' : checkMediaSig(`/v1/catalog/media/${file}`, q.exp, q.sig);
    metricInc('rave_media_requests_total', 'Permintaan berkas media menurut kelas berkas dan status tanda tangan URL.', { class: cls, auth });
    if (signed && auth !== 'signed') throw forbidden('Tautan media tidak valid atau kedaluwarsa');
    // Rendisi gratis bertanda tangan: salinan di cache bersama kedaluwarsa bersamaan dengan tautannya. Tanpa tanda tangan:
    // cache pendek di semua mode, karena saklar bisa terbaca `public` sesaat bila platform mati saat catalog start.
    const cacheControl =
      cls === 'free_rendition' && auth === 'signed'
        ? `public, max-age=${Math.max(0, Number(q.exp) - Math.floor(Date.now() / 1000))}`
        : signed
          ? 'private, max-age=3600'
          : cls === 'free_rendition'
            ? 'public, max-age=3600'
            : 'public, max-age=31536000, immutable';
    const p = join(UPLOAD_DIR, file);
    if (!existsSync(p) || !statSync(p).isFile()) {
      // Cache lokal tidak punya berkas ini: driver s3 → ambil dari bucket (akses SUDAH divalidasi di atas; bucket tidak pernah publik).
      if (!store || isKnownMissing(file)) throw notFound('Media');
      // Gambar kecil → jadikan cache lokal agar varian WebP/`?w=` memakai jalur yang sama; selain itu (master/rendisi besar) alirkan langsung.
      if (isRasterImage(file)) {
        if (!(await ensureLocal(file))) throw notFound('Media');
      } else {
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
        let o;
        try {
          o = await store.get(`${UPLOADS_PREFIX}${file}`, range && (range[1] || range[2]) ? String(req.headers.range) : undefined);
        } catch (e) {
          if ((e as { status?: number }).status === 416) return reply.status(416).send();
          throw e;
        }
        if (!o) {
          markMissing(file);
          throw notFound('Media');
        }
        const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
        reply.header('content-type', MIME[ext] ?? 'application/octet-stream').header('accept-ranges', 'bytes');
        reply.header('cache-control', cacheControl);
        if (o.headers.contentLength != null) reply.header('content-length', o.headers.contentLength);
        if (o.status === 206 && o.headers.contentRange) reply.status(206).header('content-range', o.headers.contentRange);
        return reply.send(o.stream);
      }
    }
    const size = statSync(p).size;
    // Gambar publik: `?w=` → varian WebP diperkecil (cache disk); tanpa `?w` gambar besar dikirim sebagai WebP ≤ 1280 px
    // bila browser menerimanya (Vary: Accept). Gagal membuat varian → kirim asli. (Performa LCP; asli tetap utuh.)
    let variantFallback = false;
    if (!signed && isRasterImage(file)) {
      const w = Number((req.query as { w?: string }).w);
      const acceptsWebp = /image\/webp/.test(String(req.headers.accept ?? ''));
      const width = Number.isFinite(w) && w > 0 ? snapWidth(w) : acceptsWebp && shouldOptimize(size) ? DEFAULT_MAX_WIDTH : 0;
      if (width) {
        const v = await imageVariant(file, width);
        if (v) {
          reply.header('content-type', 'image/webp').header('cache-control', 'public, max-age=31536000, immutable').header('vary', 'Accept');
          reply.header('content-length', statSync(v).size);
          return reply.send(createReadStream(v));
        }
      }
      reply.header('vary', 'Accept');
      // Varian gagal/ditunda (antrean penuh) → asli dikirim sementara; jangan di-cache immutable di URL varian.
      variantFallback = width > 0;
    }
    const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
    reply.header('content-type', MIME[ext] ?? 'application/octet-stream');
    reply.header('accept-ranges', 'bytes');
    reply.header('cache-control', variantFallback ? 'public, max-age=60' : cacheControl);
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        reply.header('content-range', `bytes */${size}`);
        return reply.status(416).send();
      }
      reply.status(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1);
      return reply.send(createReadStream(p, { start, end }));
    }
    reply.header('content-length', size);
    return reply.send(createReadStream(p));
  });
}
