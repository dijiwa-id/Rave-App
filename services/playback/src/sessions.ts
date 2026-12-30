import { sharedCity } from './consent.js';
import type { FastifyInstance } from 'fastify';
import { resolvePlayback, type AudioMeta, type Renditions } from '@rave/domain/audio';
import { Readable } from 'node:stream';
import { callService, HttpError, notFound, qualityPolicy, serviceUrl, settings, signProtectedMediaUrl, uuidv7, z, type ServiceContext } from '@rave/service-kit';
import { clampRange, previewByteCap } from './preview-cap.js';
import { signStream, verifyStream } from './util.js';

const body = z
  .object({
    track_id: z.string().uuid().optional(),
    episode_id: z.string().uuid().optional(),
    quality: z.enum(['auto', 'low', 'normal', 'high', 'lossless']).default('auto'),
    source: z.enum(['editorial', 'search', 'profile', 'library', 'playlist', 'radio', 'other']).optional(),
  })
  .refine((b) => !!b.track_id !== !!b.episode_id, 'Isi salah satu: track_id atau episode_id');

export async function sessionRoutes(app: FastifyInstance, { db, name }: ServiceContext) {
  /** Entitlement + token pemutaran + URL bertanda tangan (TDD §11.3 alur pemutaran). */
  app.post('/v1/playback/sessions', async (req, reply) => {
    const b = body.parse(req.body ?? {});
    const user = req.user;
    let media: {
      audio_url: string | null;
      duration_ms: number;
      artist_id?: string;
      loudness_gain_db?: number;
      rendition_gains_db?: Partial<Record<string, number>>;
      audio_meta?: AudioMeta | null;
      renditions?: Renditions | null;
    };
    if (b.track_id) {
      const t = await callService<any>(name, 'catalog', `/internal/tracks/${b.track_id}/media`).catch((e) => {
        if (e instanceof HttpError && e.status === 404) throw notFound('Lagu');
        throw e;
      });
      // Hanya rilis LIVE yang bisa diputar lewat sesi (URL master/Premium ditandatangani di bawah). Pratinjau rilis yang belum
      // tayang untuk artis pemilik/admin lewat GET /v1/studio/tracks/:id/preview (tidak tercatat sebagai stream).
      if (t.status !== 'LIVE' || !t.audio_url) throw notFound('Lagu');
      media = t;
    } else {
      const e = await callService<any>(name, 'catalog', `/internal/episodes/${b.episode_id}/media`).catch((err) => {
        if (err instanceof HttpError && err.status === 404) throw notFound('Episode');
        throw err;
      });
      if (!e.audio_url) throw notFound('Episode');
      // REQ-POD-02: episode premium hanya untuk pelanggan Premium.
      if (e.is_premium && !user?.premium) throw new HttpError(402, 'Payment Required', 'Episode ini khusus pelanggan Premium', { upgrade_url: '/premium' });
      media = e;
    }

    const id = uuidv7();
    const previewOnly = !user; // REQ-WEB-04: anonim mendapat pratinjau (durasi: streaming.preview_seconds)
    const ttlSec = Math.max(15 * 60, Math.ceil(media.duration_ms / 1000) + 10 * 60);
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    // Hak kualitas per tier dari kebijakan Super Admin (Free ≤ freeMax, Premium ≤ premiumMax, batas resolusi Lossless,
    // FLAC on-demand) — packages/domain/src/audio.ts.
    const policy = qualityPolicy();
    const choice = resolvePlayback({
      requested: b.quality,
      premium: !!user?.premium,
      preview: previewOnly,
      losslessEnabled: policy.losslessEnabled,
      renditions: media.renditions,
      master: { url: media.audio_url!, meta: media.audio_meta ?? null },
      policy,
    });
    if (!choice) {
      // Master lossless tanpa rendisi standar (transcoding belum selesai/dimatikan): jangan bocorkan FLAC ke non-Premium.
      throw new HttpError(503, 'Service Unavailable', 'Versi streaming standar lagu ini sedang diproses. Coba lagi sebentar lagi.', { retry_after_s: 30 });
    }
    const quality = choice.quality;
    // FLAC belum ada → minta catalog membuatnya (tidak ditunggu; sesi ini memakai AAC 320 dulu).
    const losslessPending = choice.needs === 'lossless' && !!b.track_id;
    if (losslessPending) {
      void callService(name, 'catalog', `/internal/tracks/${b.track_id}/lossless`, { method: 'POST', body: {} }).catch((e) => req.log.warn({ err: (e as Error).message }, 'permintaan lossless gagal'));
    }
    // Master asli & rendisi khusus Premium hanya bisa diambil lewat URL bertanda tangan (catalog memverifikasi; kedaluwarsa
    // bersama sesi). Rendisi gratis (AAC 64/160) mengikuti streaming.free_rendition_access; URL eksternal data demo apa adanya.
    const audioUrl = signProtectedMediaUrl(choice.url, ttlSec);
    const sessionCity = await sharedCity(name, user && !user.roles.includes('service') ? user.sub : null, user?.city);
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO sessions (id, user_id, track_id, episode_id, artist_id, quality, codec_label, city, source, preview_only, audio_url, duration_ms, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, to_timestamp($13))`,
        [
          id,
          user && !user.roles.includes('service') ? user.sub : null,
          b.track_id ?? null,
          b.episode_id ?? null,
          media.artist_id ?? null,
          quality,
          choice.codec_label,
          sessionCity,
          b.source ?? 'library',
          previewOnly,
          audioUrl,
          media.duration_ms,
          exp,
        ],
      );
      if (b.track_id && media.artist_id) {
        await tx.query(`INSERT INTO track_artists (track_id, artist_id) VALUES ($1,$2) ON CONFLICT (track_id) DO NOTHING`, [b.track_id, media.artist_id]);
      }
    });
    reply.status(201);
    return {
      session_id: id,
      stream_url: `/v1/playback/stream/${id}?exp=${exp}&sig=${signStream(id, exp)}`,
      expires_at: new Date(exp * 1000).toISOString(),
      quality,
      codec_label: choice.codec_label,
      requested_quality: b.quality,
      /** premium | preview | disabled | unavailable — klien menampilkan alasan (mis. ajakan Premium). */
      quality_capped: choice.capped,
      /** Versi Lossless sedang disiapkan (on-demand) — klien bisa memberi tahu pengguna Premium. */
      lossless_pending: losslessPending,
      loudness_gain_db: Number((choice.url === media.renditions?.[quality]?.url ? media.rendition_gains_db?.[quality] : null) ?? media.loudness_gain_db ?? 0),
      preview_only: previewOnly,
      preview_ms: previewOnly ? settings.num('streaming.preview_seconds') * 1000 : null,
      duration_ms: media.duration_ms,
    };
  });

  /**
   * URL bertanda tangan TTL pendek → 302 ke origin media.
   * Produksi: manifest HLS/DASH (CMAF, CENC) di CDN + lisensi DRM via proxy; di MVP diarahkan ke file sumber.
   */
  app.get('/v1/playback/stream/:sessionId', async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const q = req.query as { exp?: string; sig?: string; fx?: string };
    if (!q.sig || !verifyStream(sessionId, Number(q.exp), q.sig)) {
      throw new HttpError(403, 'Forbidden', 'Tautan streaming tidak valid atau kedaluwarsa');
    }
    const s = await db.one(`SELECT audio_url, preview_only, duration_ms FROM sessions WHERE id = $1`, [sessionId]);
    if (!s) throw notFound('Sesi');
    reply.header('cache-control', 'private, no-store');
    // Pratinjau anonim (#8): batas durasi ditegakkan di server — hanya N byte pertama yang diteruskan, TIDAK pernah di-302
    // ke berkas penuh (kalau tidak, curl tanpa login mengunduh seluruh lagu).
    if (s.preview_only) {
      const src = /^https?:\/\//i.test(s.audio_url) ? s.audio_url : `${serviceUrl('catalog')}${s.audio_url}`;
      const probe = await fetch(src, { headers: { range: 'bytes=0-0' }, redirect: 'follow', signal: AbortSignal.timeout(10_000) }).catch(() => null);
      const total = Number(/\/(\d+)$/.exec(probe?.headers.get('content-range') ?? '')?.[1] ?? probe?.headers.get('content-length') ?? 0);
      await probe?.body?.cancel().catch(() => {});
      if (!probe || (probe.status !== 206 && probe.status !== 200) || !(total > 0)) throw new HttpError(502, 'Bad Gateway', 'Media tidak dapat diambil');
      const cap = previewByteCap(total, Number(s.duration_ms) || 0, settings.num('streaming.preview_seconds') * 1000);
      const r = clampRange(req.headers.range, cap);
      if (r === 'unsatisfiable') return reply.status(416).header('content-range', `bytes */${cap}`).send();
      const ac = new AbortController();
      req.raw.once('close', () => ac.abort());
      const headerTimer = setTimeout(() => ac.abort(), 10_000);
      const upstream = await fetch(src, { headers: { range: `bytes=${r.start}-${r.end}` }, redirect: 'follow', signal: ac.signal })
        .catch(() => null)
        .finally(() => clearTimeout(headerTimer));
      if (!upstream || !upstream.body || upstream.status !== 206) {
        await upstream?.body?.cancel().catch(() => {});
        throw new HttpError(502, 'Bad Gateway', 'Media tidak dapat diambil');
      }
      reply.status(r.partial ? 206 : 200);
      reply.header('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream');
      reply.header('accept-ranges', 'bytes');
      reply.header('content-length', r.end - r.start + 1);
      if (r.partial) reply.header('content-range', `bytes ${r.start}-${r.end}/${cap}`);
      return reply.send(Readable.fromWeb(upstream.body as any));
    }
    // `fx=1`: klien merutekan audio lewat Web Audio (equalizer/normalisasi). Media di origin LAIN (URL eksternal data
    // lama/demo) akan "tainted" & senyap tanpa CORS → khusus kasus ini diteruskan lewat server (dukung Range).
    // Media milik RAVE (`/v1/catalog/media/...`) tetap di-redirect: sudah satu origin, tanpa beban bandwidth tambahan.
    if (q.fx === '1' && /^https?:\/\//i.test(s.audio_url)) {
      // Batalkan unduhan upstream saat pendengar skip/seek (koneksi klien tutup); batas 10 dtk hanya untuk header.
      const ac = new AbortController();
      req.raw.once('close', () => ac.abort());
      const headerTimer = setTimeout(() => ac.abort(), 10_000);
      const upstream = await fetch(s.audio_url, { headers: req.headers.range ? { range: String(req.headers.range) } : {}, redirect: 'follow', signal: ac.signal })
        .catch(() => null)
        .finally(() => clearTimeout(headerTimer));
      if (!upstream || !upstream.body || (upstream.status !== 200 && upstream.status !== 206)) {
        await upstream?.body?.cancel().catch(() => {}); // lepaskan koneksi undici
        throw new HttpError(502, 'Bad Gateway', 'Media tidak dapat diambil');
      }
      reply.status(upstream.status);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        const v = upstream.headers.get(h);
        if (v) reply.header(h, v);
      }
      return reply.send(Readable.fromWeb(upstream.body as any));
    }
    return reply.redirect(s.audio_url, 302);
  });
}
