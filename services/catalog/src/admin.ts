import type { FastifyInstance } from 'fastify';
import { audit, badRequest, config, conflict, isSuperAdmin, forbidden, notFound, publish, requirePermission, settings, unauthorized, wakeJob, z, type Client, type Job, type ServiceContext, patchOf } from '@rave/service-kit';
import { EPISODE_VISIBLE, isUuid, releaseFull, releasesFull } from './queries.js';
import { publishArtist } from './artists.js';
import { open as fsOpen } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureLocal, imageSize, UPLOAD_DIR } from './storage.js';
import { requestLossless } from './audio.js';
import { loudnessGain, renditionGains } from '@rave/domain/audio-qc';
import { queueReleaseSpectra } from './spectrum.js';
import { publishOfflineRevoked } from './offline.js';

/** Dimensi artwork dari header berkas lokal (tanpa memuat seluruh gambar). null = eksternal / tidak terbaca. */
export async function artworkSize(url: string | null): Promise<{ width: number; height: number; bytes: number } | null> {
  const m = url ? /^\/v1\/catalog\/media\/([\w.-]+\.(?:jpe?g|png|webp))$/i.exec(url) : null;
  if (!m) return null;
  let fh;
  try {
    if (!(await ensureLocal(m[1]!))) return null; // driver s3: ambil ke cache lokal dulu
    fh = await fsOpen(join(UPLOAD_DIR, m[1]!), 'r');
    const st = await fh.stat();
    const buf = Buffer.alloc(Math.min(st.size, 256 * 1024));
    await fh.read(buf, 0, buf.length, 0);
    const d = imageSize(buf);
    return d ? { ...d, bytes: st.size } : null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/** Masalah kualitas artwork untuk kurasi. */
function artworkIssues(url: string | null, size: { width: number; height: number } | null): string[] {
  if (!url) return ['missing'];
  const out: string[] = [];
  if (!url.startsWith('/v1/catalog/')) out.push('external');
  if (size) {
    if (size.width !== size.height) out.push('not_square');
    if (Math.min(size.width, size.height) < 3000) out.push('low_res');
  }
  return out;
}

/**
 * Persetujuan split sebagai syarat QC diatur pengaturan `catalog.qc_require_split_approval`:
 * - mati (default, fase awal): persetujuan admin RAVE / Super Admin di QC sudah cukup — split tertunda TIDAK diubah
 *   (tetap tercatat, pihaknya bisa menyetujui kemudian) & jumlahnya dicatat di audit (`splits_pending`);
 * - aktif (REQ-STU-02): wajib menunggu semua pihak, kecuali Super Admin di lingkungan dev (NODE_ENV ≠ production) —
 *   split tertunda ditandai disetujui & dicatat di audit (`dev_split_bypass`).
 */
const splitsRequired = () => settings.bool('catalog.qc_require_split_approval');
const devSplitBypass = (u: Parameters<typeof isSuperAdmin>[0]) => config.isDev && isSuperAdmin(u);

/** Tanggal hari ini di WIB (rilis default 00:00 WIB, §7.4). */
const todayWib = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);

export async function goLive(tx: Client, releaseId: string) {
  // Kondisional pada status: replika lain / klik ganda tidak menayangkan (dan mengumumkan) rilis yang sama dua kali.
  const r = await tx.query(
    `UPDATE releases SET status = 'LIVE', published_at = now(), updated_at = now() WHERE id = $1 AND status IN ('SCHEDULED','IN_REVIEW') RETURNING id, artist_id, title`,
    [releaseId],
  );
  const rel = r.rows[0];
  if (!rel) return false;
  const t = await tx.query(`SELECT id FROM tracks WHERE release_id = $1 ORDER BY track_number`, [releaseId]);
  // Amplop spektrum LCD pemutar dibuat di latar (worker track-spectrum); tidak memblokir penayangan.
  await queueReleaseSpectra(tx, releaseId);
  await publish(tx, 'catalog.release.published', releaseId, {
    releaseId,
    artistId: rel.artist_id,
    title: rel.title,
    trackIds: t.rows.map((x) => x.id),
  });
  return true;
}

const CATEGORY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const categoryBody = z.object({
  name: z.string().trim().min(1, 'Nama wajib diisi').max(40),
  color: z.string().regex(HEX, 'Warna harus heks #RRGGBB'),
  image_url: z.string().max(300).nullable().optional(),
  /** Genre katalog yang mengisi halaman kategori (kosong = semua). */
  genres: z.array(z.string().max(40)).max(20).default([]),
  /** Tautan tile; kosong = halaman kategori `/app/genre/:id`. Khusus rute aplikasi (`/app…`). */
  href: z
    .string()
    .trim()
    .max(200)
    .regex(/^\/app(\/|$|\?)/, 'Tautan harus rute aplikasi, mis. /app/podcasts')
    .nullable()
    .optional(),
  reason: z.string().trim().max(300).optional(),
});

/** Gambar kategori: unggahan selesai (artwork) di bucket uploads, gambar demo bawaan, atau kosong. */
async function assertCategoryImage(q: Client | ServiceContext['db'], url: string | null | undefined) {
  if (!url) return;
  if (url.startsWith('/v1/catalog/demo-art/')) return;
  if (!url.startsWith('/v1/catalog/media/')) throw badRequest('Gambar kategori harus diunggah lewat dashboard (JPG/PNG)');
  const name = url.split('/v1/catalog/media/')[1]!.split(/[?#]/)[0];
  const res = await (q as Client).query(`SELECT kind, completed_at, purpose FROM uploads WHERE stored_name = $1`, [name]);
  const up = (Array.isArray(res) ? res[0] : res.rows[0]) as { kind: string; completed_at: string | null; purpose: string } | undefined;
  // Hanya gambar yang diunggah khusus untuk kategori — bukan sampul playlist pengguna atau artwork draf rilis.
  if (!up || up.kind !== 'artwork' || !up.completed_at || up.purpose !== 'category') throw badRequest('Gambar kategori harus berupa gambar yang sudah diunggah (JPG/PNG)');
}

export async function adminRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // ---------- Kurasi katalog: kategori Jelajahi (tambah/ubah/hapus/urutkan + gambar) & artwork rilis ----------
  // Izin `catalog.curate` (Peran & Akses → Konten; Super Admin selalu boleh).
  app.register(async (s) => {
    s.addHook('preHandler', requirePermission('catalog.curate'));
    // ---- Kurasi artwork (izin catalog.curate): galeri semua sampul + ganti / minta ganti ----
    s.get('/v1/admin/artwork', async (req) => {
      const q = z
        .object({ filter: z.enum(['all', 'pending', 'issues']).default('all'), q: z.string().trim().max(100).optional(), status: z.string().max(20).optional() })
        .parse(req.query);
      const params: unknown[] = [];
      const where: string[] = [];
      if (q.filter === 'pending') where.push('r.pending_cover_url IS NOT NULL');
      if (q.status) where.push(`r.status = $${params.push(q.status)}`);
      if (q.q) where.push(`(r.title ILIKE $${params.push(`%${q.q}%`)} OR a.name ILIKE $${params.length})`);
      const rows = await db.query(
        `SELECT r.id, r.title, r.status, r.cover_url, r.pending_cover_url, r.pending_cover_at, r.cover_review_note, r.updated_at, a.name AS artist_name, a.id AS artist_id
           FROM releases r JOIN artists a ON a.id = r.artist_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY (r.pending_cover_url IS NOT NULL) DESC, r.updated_at DESC LIMIT 120`,
        params,
      );
      const data = [];
      for (const r of rows) {
        const size = await artworkSize(r.cover_url);
        const issues = artworkIssues(r.cover_url, size);
        if (q.filter === 'issues' && !issues.length) continue;
        data.push({
          id: r.id, title: r.title, status: r.status, artist_name: r.artist_name, artist_id: r.artist_id,
          cover_url: r.cover_url, size, issues,
          pending_cover: r.pending_cover_url ? { url: r.pending_cover_url, submitted_at: r.pending_cover_at, size: await artworkSize(r.pending_cover_url) } : null,
          review_note: r.cover_review_note, updated_at: r.updated_at,
        });
      }
      return { data };
    });

    /** Super Admin mengganti artwork langsung (mis. melanggar pedoman, kualitas buruk, salah unggah). Wajib beralasan; artis dinotifikasi. */
    s.post('/v1/admin/artwork/:id/replace', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Rilis');
      const b = z.object({ cover_url: z.string().max(1000), reason: z.string().trim().min(5, 'Alasan minimal 5 karakter').max(1000) }).parse(req.body);
      const name = /^\/v1\/catalog\/media\/([\w.-]+)$/.exec(b.cover_url)?.[1];
      const up = name ? await db.one(`SELECT kind, completed_at, purpose FROM uploads WHERE stored_name = $1`, [name]) : null;
      if (!up || up.kind !== 'artwork' || !up.completed_at || up.purpose !== 'release') throw badRequest('Artwork harus berupa gambar yang sudah diunggah (JPG/PNG)');
      return db.tx(async (tx) => {
        const r = (await tx.query(`SELECT id, title, artist_id, cover_url FROM releases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!r) throw notFound('Rilis');
        await tx.query(
          `UPDATE releases SET cover_url = $2, pending_cover_url = NULL, pending_cover_at = NULL, pending_cover_by = NULL, cover_review_note = $3, updated_at = now() WHERE id = $1`,
          [id, b.cover_url, `Diganti tim kurasi RAVE: ${b.reason}`],
        );
        await publish(tx, 'catalog.release.cover_curated', id, { releaseId: id, artistId: r.artist_id, title: r.title, action: 'replaced', reason: b.reason });
        await audit(tx, { actorId: req.user!.sub, action: 'artwork.replace', entity: 'release', entityId: id, data: { from: r.cover_url, to: b.cover_url, reason: b.reason }, ip: req.ip });
        return { id, cover_url: b.cover_url };
      });
    });

    /** Minta artis/manajemen mengganti artwork (sampul lama tetap tayang sampai artis mengajukan yang baru). */
    s.post('/v1/admin/artwork/:id/request-change', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Rilis');
      const b = z.object({ reason: z.string().trim().min(5, 'Alasan minimal 5 karakter').max(1000) }).parse(req.body);
      return db.tx(async (tx) => {
        const r = (await tx.query(`SELECT id, title, artist_id FROM releases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!r) throw notFound('Rilis');
        await tx.query(`UPDATE releases SET cover_review_note = $2, updated_at = now() WHERE id = $1`, [id, `Diminta ganti oleh tim kurasi RAVE: ${b.reason}`]);
        await publish(tx, 'catalog.release.cover_curated', id, { releaseId: id, artistId: r.artist_id, title: r.title, action: 'change_requested', reason: b.reason });
        await audit(tx, { actorId: req.user!.sub, action: 'artwork.request_change', entity: 'release', entityId: id, data: b, ip: req.ip });
        return { id, requested: true };
      });
    });

    const LIST = `SELECT id, name, color, image_url, href, genres, position, updated_at FROM categories ORDER BY position, name`;
    const list = () => db.query(LIST);

    s.get('/v1/admin/catalog/categories', async () => ({ data: await list() }));

    s.post('/v1/admin/catalog/categories', async (req, reply) => {
      const b = categoryBody.extend({ id: z.string().trim().toLowerCase().max(40).regex(CATEGORY_ID, 'ID huruf kecil/angka dipisah tanda hubung, mis. jazz-malam') }).parse(req.body);
      await assertCategoryImage(db, b.image_url);
      return db.tx(async (tx) => {
        const pos = (await tx.query(`SELECT coalesce(max(position), -1) + 1 AS p FROM categories`)).rows[0].p;
        const href = b.href || `/app/genre/${b.id}`;
        // ON CONFLICT: dua permintaan bersamaan dengan id sama → yang kalah mendapat 409, bukan 500.
        const ins = await tx.query(
          `INSERT INTO categories (id, name, color, image_url, href, genres, position, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now()) ON CONFLICT (id) DO NOTHING`,
          [b.id, b.name, b.color.toLowerCase(), b.image_url ?? null, href, b.genres, pos],
        );
        if (!ins.rowCount) throw conflict(`Kategori "${b.id}" sudah ada`);
        await audit(tx, { actorId: req.user!.sub, action: 'category.create', entity: 'category', entityId: b.id, data: { ...b, href }, ip: req.ip });
        reply.status(201);
        return (await tx.query(`SELECT id, name, color, image_url, href, genres, position, updated_at FROM categories WHERE id = $1`, [b.id])).rows[0];
      });
    });

    s.patch('/v1/admin/catalog/categories/:id', async (req) => {
      const { id } = req.params as { id: string };
      const b = patchOf(categoryBody).parse(req.body);
      if (b.image_url !== undefined) await assertCategoryImage(db, b.image_url);
      return db.tx(async (tx) => {
        const cur = (await tx.query(`SELECT * FROM categories WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!cur) throw notFound('Kategori');
        const next = {
          name: b.name ?? cur.name,
          color: (b.color ?? cur.color).toLowerCase(),
          image_url: b.image_url !== undefined ? b.image_url : cur.image_url,
          href: b.href !== undefined ? b.href || `/app/genre/${id}` : cur.href,
          genres: b.genres ?? cur.genres,
        };
        await tx.query(`UPDATE categories SET name = $2, color = $3, image_url = $4, href = $5, genres = $6, updated_at = now() WHERE id = $1`, [
          id, next.name, next.color, next.image_url, next.href, next.genres,
        ]);
        const { reason, ...changes } = b;
        await audit(tx, { actorId: req.user!.sub, action: 'category.update', entity: 'category', entityId: id, data: { changes, reason }, ip: req.ip });
        return (await tx.query(`SELECT id, name, color, image_url, href, genres, position, updated_at FROM categories WHERE id = $1`, [id])).rows[0];
      });
    });

    s.delete('/v1/admin/catalog/categories/:id', async (req) => {
      const { id } = req.params as { id: string };
      return db.tx(async (tx) => {
        const cur = (await tx.query(`DELETE FROM categories WHERE id = $1 RETURNING id, name, href, genres`, [id])).rows[0];
        if (!cur) throw notFound('Kategori');
        // Rapatkan urutan.
        await tx.query(`UPDATE categories c SET position = o.rn - 1 FROM (SELECT id, row_number() OVER (ORDER BY position, name) AS rn FROM categories) o WHERE o.id = c.id`);
        await audit(tx, { actorId: req.user!.sub, action: 'category.delete', entity: 'category', entityId: id, data: cur, ip: req.ip });
        return { deleted: id };
      });
    });

    /** Urutan tampil di Jelajahi (semua id, urutan baru). */
    s.put('/v1/admin/catalog/categories/order', async (req) => {
      const b = z.object({ ids: z.array(z.string().max(40)).min(1).max(200) }).parse(req.body);
      return db.tx(async (tx) => {
        const all = (await tx.query(`SELECT id FROM categories ORDER BY position FOR UPDATE`)).rows.map((x: { id: string }) => x.id);
        if (all.length !== b.ids.length || new Set(b.ids).size !== b.ids.length || !b.ids.every((x) => all.includes(x)))
          throw badRequest('Daftar urutan harus memuat semua kategori tepat sekali');
        for (const [i, cid] of b.ids.entries()) await tx.query(`UPDATE categories SET position = $2 WHERE id = $1`, [cid, i]);
        await audit(tx, { actorId: req.user!.sub, action: 'category.reorder', entity: 'category', entityId: null, data: { ids: b.ids }, ip: req.ip });
        return { data: (await tx.query(LIST)).rows }; // dalam transaksi: urutan baru, bukan snapshot lama
      });
    });
  });

  // ---------- QC konten (REQ-ADM-02) ----------
  app.register(async (s) => {
    s.addHook('preHandler', requirePermission('qc.review'));

    s.get('/v1/admin/qc/releases', async (req) => {
      const { status } = z
        .object({ status: z.enum(['DRAFT', 'IN_REVIEW', 'SCHEDULED', 'LIVE', 'REJECTED', 'TAKEN_DOWN']).default('IN_REVIEW') })
        .parse(req.query);
      // Dibatasi 100 & dimuat batch: status LIVE bisa berisi seluruh katalog.
      const ids = await db.query(`SELECT id FROM releases WHERE status = $1 ORDER BY submitted_at NULLS LAST, created_at LIMIT 100`, [status]);
      const full = await releasesFull(
        db,
        ids.map((x: { id: string }) => x.id),
      );
      const data = [];
      for (const r of full) {
        const id = r.id;
        // Sinyal untuk reviewer: duplikasi judul/ISRC di katalog (pengganti fingerprint audio di MVP).
        r.qc_signals = await db.query(
          `SELECT t.title, t.isrc, x.release_id AS duplicate_release_id, x.title AS duplicate_title
           FROM tracks t JOIN tracks x ON x.id <> t.id AND x.release_id <> t.release_id AND (x.isrc = t.isrc OR lower(x.title) = lower(t.title) AND x.artist_id <> t.artist_id)
           WHERE t.release_id = $1 LIMIT 10`,
          [id],
        );
        // Peringatan non-blokir untuk reviewer (mis. ISRC belum ada saat kode pendaftar RAVE belum diatur).
        r.qc_warnings = (r.tracks as { title: string; isrc: string | null }[])
          .filter((t) => !t.isrc)
          .map((t) => `"${t.title}": ISRC kosong`);
        const pendingSplits = await db.query(
          `SELECT t.title, rs.party_name, rs.type FROM rights_shares rs JOIN tracks t ON t.id = rs.track_id WHERE t.release_id = $1 AND rs.approved_at IS NULL`,
          [id],
        );
        // Dev saja: Super Admin boleh melewati persetujuan split (lihat devSplitBypass di bawah).
        const note = !splitsRequired()
          ? 'tidak menghalangi persetujuan — fase awal: persetujuan admin RAVE cukup'
          : devSplitBypass(req.user)
            ? 'dev: Super Admin dapat menyetujui — split ditandai disetujui otomatis'
            : 'rilis tidak dapat disetujui';
        for (const p of pendingSplits) r.qc_warnings.push(`"${p.title}": split ${p.type} ${p.party_name} belum disetujui (${note})`);
        delete r.artist_id;
        data.push(r);
      }
      return { data };
    });

    // ---- Pengajuan ganti sampul rilis yang sudah tayang ----
    s.get('/v1/admin/qc/covers', async () => {
      const rows = await db.query(
        `SELECT r.id, r.title, r.status, r.cover_url, r.pending_cover_url, r.pending_cover_at, a.name AS artist_name
           FROM releases r JOIN artists a ON a.id = r.artist_id WHERE r.pending_cover_url IS NOT NULL ORDER BY r.pending_cover_at`,
      );
      return { data: rows.map((r: any) => ({ id: r.id, title: r.title, status: r.status, artist_name: r.artist_name, current_cover: r.cover_url, pending_cover: r.pending_cover_url, submitted_at: r.pending_cover_at })) };
    });

    s.post('/v1/admin/qc/covers/:id/decision', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Rilis');
      const b = z.object({ approve: z.boolean(), reason: z.string().trim().max(1000).optional() }).parse(req.body);
      if (!b.approve && (b.reason ?? '').length < 5) throw badRequest('Alasan penolakan sampul wajib diisi (min. 5 karakter)');
      return db.tx(async (tx) => {
        const r = (await tx.query(`SELECT id, title, artist_id, pending_cover_url FROM releases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!r) throw notFound('Rilis');
        if (!r.pending_cover_url) throw conflict('Tidak ada pengajuan sampul untuk rilis ini');
        if (b.approve)
          await tx.query(`UPDATE releases SET cover_url = pending_cover_url, pending_cover_url = NULL, pending_cover_at = NULL, pending_cover_by = NULL, cover_review_note = NULL, updated_at = now() WHERE id = $1`, [id]);
        else
          await tx.query(`UPDATE releases SET pending_cover_url = NULL, pending_cover_at = NULL, pending_cover_by = NULL, cover_review_note = $2, updated_at = now() WHERE id = $1`, [id, b.reason]);
        await publish(tx, 'catalog.release.cover_reviewed', id, { releaseId: id, artistId: r.artist_id, title: r.title, approved: b.approve, reason: b.approve ? null : b.reason! });
        await audit(tx, { actorId: req.user!.sub, action: b.approve ? 'qc.cover_approve' : 'qc.cover_reject', entity: 'release', entityId: id, data: b, ip: req.ip });
        return { id, approved: b.approve };
      });
    });

    // ---- Pengajuan perubahan metadata rilis yang sudah lolos QC (Artist Studio) ----
    s.get('/v1/admin/qc/changes', async () => {
      const rows = await db.query(
        `SELECT r.id, r.title, r.status, r.genre, r.label, r.explicit, to_char(r.release_date,'YYYY-MM-DD') AS release_date,
                r.cover_url, r.pending_changes, r.pending_changes_at, a.name AS artist_name,
                (SELECT coalesce(json_agg(json_build_object('id', t.id, 'title', t.title, 'explicit', t.explicit, 'track_number', t.track_number) ORDER BY t.track_number), '[]')
                   FROM tracks t WHERE t.release_id = r.id) AS tracks
           FROM releases r JOIN artists a ON a.id = r.artist_id WHERE r.pending_changes IS NOT NULL ORDER BY r.pending_changes_at`,
      );
      return {
        data: rows.map((r: any) => ({
          id: r.id,
          title: r.title,
          status: r.status,
          artist_name: r.artist_name,
          cover_url: r.cover_url,
          submitted_at: r.pending_changes_at,
          current: { title: r.title, genre: r.genre, label: r.label, explicit: r.explicit, release_date: r.release_date, tracks: r.tracks },
          changes: r.pending_changes,
        })),
      };
    });

    s.post('/v1/admin/qc/changes/:id/decision', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Rilis');
      const b = z.object({ approve: z.boolean(), reason: z.string().trim().max(1000).optional() }).parse(req.body);
      if (!b.approve && (b.reason ?? '').length < 5) throw badRequest('Alasan penolakan perubahan wajib diisi (min. 5 karakter)');
      return db.tx(async (tx) => {
        const r = (await tx.query(`SELECT id, title, status, artist_id, pending_changes FROM releases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!r) throw notFound('Rilis');
        if (!r.pending_changes) throw conflict('Tidak ada pengajuan perubahan untuk rilis ini');
        const ch = r.pending_changes as { release: Record<string, unknown>; tracks: Record<string, Record<string, unknown>> };
        if (b.approve) {
          if (!['LIVE', 'SCHEDULED'].includes(r.status)) throw conflict(`Rilis berstatus ${r.status} — pengajuan tidak dapat diterapkan`);
          // Kunci kolom dibatasi daftar putih — pengajuan disimpan oleh server, tetapi tetap divalidasi ulang di sini.
          const REL = ['title', 'genre', 'label', 'explicit', 'release_date'];
          const TRK = ['title', 'explicit'];
          const rel = Object.entries(ch.release ?? {}).filter(([k]) => REL.includes(k));
          if (rel.some(([k]) => k === 'release_date') && r.status !== 'SCHEDULED') throw conflict('Rilis sudah tayang — tanggal rilis tidak dapat diubah');
          if (rel.length)
            await tx.query(`UPDATE releases SET ${rel.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...rel.map(([, v]) => v)]);
          for (const [trackId, d] of Object.entries(ch.tracks ?? {})) {
            const f = Object.entries(d).filter(([k]) => TRK.includes(k));
            if (f.length && isUuid(trackId))
              await tx.query(`UPDATE tracks SET ${f.map(([k], i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND release_id = $2`, [trackId, id, ...f.map(([, v]) => v)]);
          }
          await tx.query(`UPDATE releases SET pending_changes = NULL, pending_changes_at = NULL, pending_changes_by = NULL, changes_review_note = NULL WHERE id = $1`, [id]);
        } else {
          await tx.query(`UPDATE releases SET pending_changes = NULL, pending_changes_at = NULL, pending_changes_by = NULL, changes_review_note = $2, updated_at = now() WHERE id = $1`, [id, b.reason]);
        }
        const title = (ch.release?.title as string | undefined) && b.approve ? (ch.release.title as string) : r.title;
        await publish(tx, 'catalog.release.changes_reviewed', id, { releaseId: id, artistId: r.artist_id, title, approved: b.approve, reason: b.approve ? null : b.reason! });
        await audit(tx, { actorId: req.user!.sub, action: b.approve ? 'qc.changes_approve' : 'qc.changes_reject', entity: 'release', entityId: id, data: { ...b, changes: ch }, ip: req.ip });
        return { id, approved: b.approve };
      });
    });

    // ---- Pengajuan nama artis terverifikasi (Artist Studio) — slug tidak berubah ----
    s.get('/v1/admin/qc/artist-names', async () => {
      const rows = await db.query(
        `SELECT id AS artist_id, slug, image_url, name AS current_name, pending_name, pending_name_at AS submitted_at
           FROM artists WHERE pending_name IS NOT NULL ORDER BY pending_name_at`,
      );
      return { data: rows };
    });

    s.post('/v1/admin/qc/artist-names/:artistId/decision', async (req) => {
      const { artistId } = req.params as { artistId: string };
      if (!isUuid(artistId)) throw notFound('Artis');
      const b = z.object({ approve: z.boolean(), reason: z.string().trim().max(1000).optional() }).parse(req.body);
      if (!b.approve && (b.reason ?? '').length < 5) throw badRequest('Alasan penolakan nama wajib diisi (min. 5 karakter)');
      return db.tx(async (tx) => {
        const a = (await tx.query(`SELECT name, pending_name FROM artists WHERE id = $1 FOR UPDATE`, [artistId])).rows[0];
        if (!a) throw notFound('Artis');
        if (!a.pending_name) throw conflict('Tidak ada pengajuan nama untuk artis ini');
        if (b.approve)
          await tx.query(
            `UPDATE artists SET name = pending_name, pending_name = NULL, pending_name_at = NULL, pending_name_by = NULL, name_review_note = NULL, updated_at = now() WHERE id = $1`,
            [artistId],
          );
        else
          await tx.query(
            `UPDATE artists SET pending_name = NULL, pending_name_at = NULL, pending_name_by = NULL, name_review_note = $2, updated_at = now() WHERE id = $1`,
            [artistId, b.reason],
          );
        const name = b.approve ? a.pending_name : a.name;
        await publish(tx, 'catalog.artist.name_reviewed', artistId, { artistId, name, pendingName: a.pending_name, approved: b.approve, reason: b.approve ? null : b.reason! });
        await audit(tx, { actorId: req.user!.sub, action: b.approve ? 'qc.artist_name_approve' : 'qc.artist_name_reject', entity: 'artist', entityId: artistId, data: { ...b, from: a.name, to: a.pending_name }, ip: req.ip });
        if (b.approve) await publishArtist(tx, artistId);
        return { artist_id: artistId, approved: b.approve, name };
      });
    });

    s.post('/v1/admin/qc/releases/:id/decision', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Rilis');
      const b = z.object({ approve: z.boolean(), reason: z.string().max(1000).optional() }).parse(req.body);
      let devBypassed = 0;
      let splitsPending = 0;
      return db.tx(async (tx) => {
        const cur = (await tx.query(`SELECT id, status, artist_id, title, to_char(release_date,'YYYY-MM-DD') AS d FROM releases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!cur) throw notFound('Rilis');
        if (cur.status !== 'IN_REVIEW') throw conflict(`Rilis berstatus ${cur.status}, bukan IN_REVIEW`);
        if (b.approve) {
          // Split hak: wajib disetujui semua pihak hanya bila catalog.qc_require_split_approval aktif (REQ-STU-02); fase awal cukup admin.
          const pending = (
            await tx.query(`SELECT count(*)::int AS n FROM rights_shares rs JOIN tracks t ON t.id = rs.track_id WHERE t.release_id = $1 AND rs.approved_at IS NULL`, [id])
          ).rows[0].n;
          if (pending > 0 && !splitsRequired()) splitsPending = pending;
          else if (pending > 0) {
            if (!devSplitBypass(req.user)) throw conflict(`Masih ada ${pending} pihak split yang belum menyetujui bagiannya — rilis belum dapat disetujui`);
            // Lingkungan dev: undangan split (MASTER/PUBLISHING) tidak perlu ditunggu agar rilis demo bisa diuji ujung-ke-ujung.
            await tx.query(
              `UPDATE rights_shares rs SET approved_at = now() FROM tracks t WHERE t.id = rs.track_id AND t.release_id = $1 AND rs.approved_at IS NULL`,
              [id],
            );
            devBypassed = pending;
          }
          if (cur.d > todayWib()) await tx.query(`UPDATE releases SET status = 'SCHEDULED', qc_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
          else await goLive(tx, id);
        } else {
          const reason = b.reason?.trim() || 'Tidak memenuhi pedoman konten';
          await tx.query(`UPDATE releases SET status = 'REJECTED', qc_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
          await publish(tx, 'catalog.release.rejected', id, { releaseId: id, artistId: cur.artist_id, reason });
        }
        await audit(tx, { actorId: req.user!.sub, action: b.approve ? 'qc.approve' : 'qc.reject', entity: 'release', entityId: id, data: { ...b, ...(devBypassed ? { dev_split_bypass: devBypassed } : {}), ...(splitsPending ? { splits_pending: splitsPending } : {}) }, ip: req.ip });
        const out = await releaseFull(tx, id);
        delete out.artist_id;
        if (devBypassed) out.dev_split_bypass = devBypassed;
        return out;
      });
    });

    s.post('/v1/admin/qc/releases/:id/takedown', async (req) => {
      const { id } = req.params as { id: string };
      const b = z.object({ reason: z.string().min(3).max(1000) }).parse(req.body);
      await db.tx(async (tx) => {
        const r = (await tx.query(`UPDATE releases SET status = 'TAKEN_DOWN', qc_reason = $2, updated_at = now() WHERE id = $1 RETURNING id`, [id, b.reason])).rows[0];
        if (!r) throw notFound('Rilis');
        await audit(tx, { actorId: req.user!.sub, action: 'qc.takedown', entity: 'release', entityId: id, data: b, ip: req.ip });
        // Unduhan offline lagu rilis ini dicabut (P-7).
        const t = await tx.query(`SELECT id FROM tracks WHERE release_id = $1`, [id]);
        await publishOfflineRevoked(tx, 'track', t.rows.map((x: { id: string }) => x.id), 'TAKEN_DOWN');
      });
      return releaseFull(db, id);
    });
  });

  // ---------- Internal (antar-service; tidak diekspos gateway) ----------
  app.register(async (s) => {
    s.addHook('preHandler', async (req) => {
      if (!req.user) throw unauthorized();
      if (!req.user.roles.includes('service') && !req.user.roles.includes('admin')) throw forbidden('Khusus service');
    });

    // Metadata unggahan berdasarkan nama berkas (`<uuid>.<jpg|jpeg|png|webp>`) — dipakai service lain memverifikasi poster.
    s.get('/internal/uploads/by-name/:name', async (req) => {
      const { name } = req.params as { name: string };
      const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)$/i.exec(name);
      if (!m) throw notFound('Upload');
      // Cocokkan lewat id: stored_name bisa berubah .png → .webp saat complete.
      const u = await db.one(`SELECT stored_name, purpose, user_id, org_id, completed_at FROM uploads WHERE id = $1`, [m[1].toLowerCase()]);
      if (!u) throw notFound('Upload');
      return { name: u.stored_name, purpose: u.purpose, user_id: u.user_id, org_id: u.org_id, completed: !!u.completed_at };
    });

    s.get('/internal/tracks/:id/media', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Lagu');
      // Master + metadata + rendisi (bila audio_url menunjuk berkas upload; URL eksternal/demo → null).
      const t = await db.one(
        `SELECT t.id, r.status, t.audio_url, t.duration_ms, t.artist_id, t.loudness_gain_db, t.title, t.release_id,
                u.audio_meta, coalesce(u.renditions, '{}'::jsonb) AS renditions, u.transcode_status
         FROM tracks t JOIN releases r ON r.id = t.release_id
         LEFT JOIN uploads u ON u.stored_name = split_part(t.audio_url, '/v1/catalog/media/', 2)
         WHERE t.id = $1`,
        [id],
      );
      if (!t) throw notFound('Lagu');
      // Gain normalisasi dari pengukuran EBU R128 (bila ada) memakai target terkini di pengaturan; selain itu nilai tersimpan (seed/lama).
      const lm = t.audio_meta?.loudness;
      if (lm && Number.isFinite(Number(lm.integrated_lufs))) {
        const target = settings.num('transcoding.loudness_target_lufs');
        const tpLimit = settings.num('transcoding.true_peak_dbtp');
        t.loudness_gain_db = loudnessGain(lm, target, tpLimit);
        t.rendition_gains_db = renditionGains(lm, t.renditions, target, tpLimit);
      }
      return t;
    });

    // Premium meminta Lossless yang belum ada (transcoding.lossless_mode = on_demand) → antrekan pembuatan FLAC.
    s.post('/internal/tracks/:id/lossless', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Lagu');
      const u = await db.one<{ id: string }>(
        `SELECT u.id FROM tracks t JOIN uploads u ON u.stored_name = split_part(t.audio_url, '/v1/catalog/media/', 2) WHERE t.id = $1`,
        [id],
      );
      if (!u) return { queued: false };
      const queued = await requestLossless(db, u.id);
      if (queued) await wakeJob(db, 'audio-transcode');
      return { queued };
    });

    s.get('/internal/episodes/:id/media', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Episode');
      // Hanya episode tayang & berupa unggahan (embed diputar di pemutar platform asal, bukan pemutar RAVE).
      const e = await db.one(
        `SELECT id, is_premium, CASE WHEN source = 'upload' THEN audio_url END AS audio_url, duration_ms, show_id, title FROM episodes e WHERE e.id = $1 AND ${EPISODE_VISIBLE}`,
        [id],
      );
      if (!e) throw notFound('Episode');
      return e;
    });

    // Pelaporan putar offline (playback, P-7 T6): artis & durasi banyak konten sekaligus (2 query). Sengaja TANPA filter
    // status: putar dari lisensi yang sah tetap dibayar walau rilis kemudian ditarik/episode disembunyikan.
    s.post('/internal/playback/meta', async (req) => {
      const b = z
        .object({ tracks: z.array(z.string().uuid()).max(200).default([]), episodes: z.array(z.string().uuid()).max(200).default([]) })
        .parse(req.body ?? {});
      const tracks: Record<string, { artist_id: string; duration_ms: number }> = {};
      const episodes: Record<string, { duration_ms: number }> = {};
      if (b.tracks.length) {
        for (const r of await db.query(`SELECT id, artist_id, duration_ms FROM tracks WHERE id = ANY($1::uuid[])`, [b.tracks]))
          tracks[r.id] = { artist_id: r.artist_id, duration_ms: Number(r.duration_ms ?? 0) };
      }
      if (b.episodes.length) {
        for (const r of await db.query(`SELECT id, duration_ms FROM episodes WHERE id = ANY($1::uuid[])`, [b.episodes])) episodes[r.id] = { duration_ms: Number(r.duration_ms ?? 0) };
      }
      return { tracks, episodes };
    });

    // File di bucket uploads yang masih dipakai (panel storage Super Admin → deteksi file yatim).
    // Upload < 24 jam dianggap dipakai: mungkin masih dalam draf yang sedang disusun.
    s.get('/internal/media/references', async () => {
      const rows = await db.query(
        `SELECT u FROM (
           SELECT image_url AS u FROM artists UNION ALL SELECT cover_url FROM artists
           UNION ALL SELECT cover_url FROM releases UNION ALL SELECT audio_url FROM tracks
           UNION ALL SELECT cover_url FROM shows UNION ALL SELECT audio_url FROM episodes UNION ALL SELECT cover_url FROM episodes
           UNION ALL SELECT image_url FROM categories
         ) x WHERE u LIKE '%/v1/catalog/media/%'
         UNION SELECT '/v1/catalog/media/' || stored_name FROM uploads WHERE created_at > now() - interval '24 hours'
         -- Artefak unduhan offline terenkripsi (P-7) bukan berkas yatim.
         UNION SELECT '/v1/catalog/media/' || path FROM offline_artifacts WHERE path IS NOT NULL
         -- Rendisi streaming milik master yang masih dipakai (atau upload < 24 jam) bukan file yatim.
         UNION SELECT r.value->>'url' FROM uploads up CROSS JOIN LATERAL jsonb_each(up.renditions) r
          WHERE up.created_at > now() - interval '24 hours'
             OR EXISTS (SELECT 1 FROM tracks t WHERE t.audio_url = '/v1/catalog/media/' || up.stored_name)
             OR EXISTS (SELECT 1 FROM episodes e WHERE e.audio_url = '/v1/catalog/media/' || up.stored_name)`,
      );
      return { files: [...new Set(rows.map((r) => String(r.u).split('/v1/catalog/media/')[1].split(/[?#]/)[0]))] };
    });

    s.get('/internal/artists/:id', async (req) => {
      const { id } = req.params as { id: string };
      const a = await db.one(`SELECT id, org_id, slug, name, image_url, city, genres, verified, monthly_listeners, followers FROM artists WHERE id = $1`, [id]);
      if (!a) throw notFound('Artis');
      return a;
    });
  });
}

/** Rilis SCHEDULED otomatis LIVE pada tanggalnya (00:00 WIB). */
export const scheduledReleaseJob: Job = {
  name: 'scheduled-releases',
  everyMs: 60_000,
  async run({ db, log }) {
    const due = await db.query(`SELECT id FROM releases WHERE status = 'SCHEDULED' AND release_date <= $1::date`, [todayWib()]);
    for (const { id } of due) {
      // Satu rilis bermasalah tidak boleh menghentikan rilis terjadwal lain di putaran yang sama.
      try {
        if (await db.tx((tx) => goLive(tx, id))) log.info({ releaseId: id }, 'rilis terjadwal tayang');
      } catch (e: any) {
        log.error({ releaseId: id, err: e?.message }, 'rilis terjadwal gagal tayang');
      }
    }
  },
};
