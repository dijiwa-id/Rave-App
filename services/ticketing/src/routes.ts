import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { QR_STEP_SECONDS, quoteTicketRefund, RESERVATION_MINUTES, rotatingCode, ticketGateKey, type TicketRefundReason } from '@rave/domain';
import { checkinOne } from './checkin.js';
import { assertPosterUsable, assertSaleWindows, mapsUrl, platformPosterName, posterUrl } from './event-fields.js';
import { waitingRoomError, waitingRoomGate, waitingRoomRoutes } from './waiting-room.js';

/** Batas tiket per paket check-in offline (ukuran respons & memori perangkat gate). */
const CHECKIN_PACK_MAX = 50_000;
import {
  assertOrg,
  audit,
  badRequest,
  conflict,
  callService,
  forbidden,
  HttpError,
  freshAuthUser,
  staffCan,
  notFound,
  publish,
  requireAuth,
  requirePermission,
  requireService,
  settings,
  slugify,
  unprocessable,
  uuidv7,
  z,
  type Client,
  type ServiceContext,
  isSuperAdmin,
  managedArtistIds,
  assertActForArtist,
  patchOf,
  assertNotSuspended,
} from '@rave/service-kit';
import { detailOut, issueTickets, orderOut, refundCancelledOrders, refundOut, refundPolicy, releasePendingOrder, releaseReservation, requestInvoice, requestRefund, summaryOut, SUMMARY_SQL, syncLineup, type Q } from './shared.js';

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

const ticketTypeBody = z.object({
  name: z.string().trim().min(1).max(60),
  price: z.number().int().min(0),
  quota: z.number().int().min(1).max(200_000),
  max_per_account: z.number().int().min(1).max(20).default(4),
  sale_starts_at: z.string().datetime({ offset: true }).nullable().optional(),
  sale_ends_at: z.string().datetime({ offset: true }).nullable().optional(),
  presale: z.boolean().optional(),
}).refine((t) => !t.sale_starts_at || !t.sale_ends_at || new Date(t.sale_ends_at) > new Date(t.sale_starts_at), {
  message: 'Akhir penjualan harus setelah awal penjualan',
  path: ['sale_ends_at'],
});
const eventBody = z.object({
  org_id: z.string().uuid(),
  booking_id: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(3).max(140),
  description: z.string().max(5000).default(''),
  city: z.string().min(2).max(80),
  venue_name: z.string().trim().min(2).max(140),
  venue_address: z.string().max(300).default(''),
  starts_at: z.string().datetime({ offset: true }),
  ends_at: z.string().datetime({ offset: true }),
  poster_url: posterUrl,
  maps_url: mapsUrl,
  artist_ids: z.array(z.string().uuid()).max(30).default([]),
  rules: z.string().max(3000).nullable().optional(),
  ticket_types: z.array(ticketTypeBody).max(20).default([]),
});

export async function uniqueEventSlug(q: Q, title: string, city: string) {
  const base = slugify(`${title} ${city}`) || 'event';
  for (let i = 0; i < 50; i++) {
    const s = i ? `${base}-${i + 1}` : base;
    if (!(await q.query(`SELECT 1 FROM events WHERE slug = $1`, [s])).rows.length) return s;
  }
  return `${base}-${randomBytes(3).toString('hex')}`;
}

export async function routes(app: FastifyInstance, { db }: ServiceContext) {
  const pool = db.pool as unknown as Q;

  async function findEvent(idOrSlug: string, q: Q = pool) {
    const r = await q.query(`${SUMMARY_SQL} WHERE ${isUuid(idOrSlug) ? 'e.id = $1' : 'e.slug = $1'}`, [idOrSlug]);
    return r.rows[0] ?? null;
  }
  /**
   * Staf event = anggota org promotor pemilik event. `readOnly`: admin back office boleh melihat (mis. draf);
   * mengubah, menerbitkan, dan check-in hanya anggota (audit go-live A1).
   */
  function assertStaff(req: FastifyRequest, e: any, readOnly = false) {
    if (readOnly && staffCan(req.user, 'ticketing.manage')) return;
    assertOrg(req.user, e.org_id);
  }
  /** Admin atau anggota org pemilik event → boleh melihat mode ruang tunggu (bukan info publik). */
  function isStaffOf(req: FastifyRequest, e: any) {
    if (!req.user) return false;
    if (staffCan(req.user, 'ticketing.manage')) return true;
    try {
      assertOrg(req.user, e.org_id);
      return true;
    } catch {
      return false;
    }
  }
  /** Mengubah/menerbitkan event: peran yang sama dengan membuat event (VIEWER/FINANCE hanya melihat & check-in). */
  const EVENT_EDITORS = ['OWNER', 'ADMIN', 'MEMBER'] as const;
  function assertEditor(req: FastifyRequest, e: any) {
    assertOrg(req.user, e.org_id, [...EVENT_EDITORS]);
  }

  // ---------------- Publik ----------------
  app.get('/v1/ticketing/events', async (req) => {
    const q = req.query as { city?: string; artist_id?: string; from?: string; q?: string; limit?: string };
    const limit = Math.min(Number(q.limit ?? 50) || 50, 100);
    const rows = await db.query(
      `${SUMMARY_SQL}
       WHERE e.status = 'PUBLISHED' AND e.ends_at >= coalesce($1::timestamptz, now())
         AND ($2::text IS NULL OR lower(e.city) = lower($2))
         AND ($3::uuid IS NULL OR $3 = ANY(e.artist_ids))
         AND ($4::text IS NULL OR e.title ILIKE '%'||$4||'%' OR e.venue_name ILIKE '%'||$4||'%')
       ORDER BY e.starts_at LIMIT $5`,
      [q.from || null, q.city || null, q.artist_id && isUuid(q.artist_id) ? q.artist_id : null, q.q || null, limit],
    );
    return { data: rows.map(summaryOut), next_cursor: null };
  });

  // Internal (storage platform): poster unggahan yang dipakai event mana pun (termasuk DRAFT) — bukan file yatim.
  app.get('/internal/media/references', { preHandler: requireService }, async () => {
    const rows = await db.query<{ u: string }>(`SELECT DISTINCT poster_url AS u FROM events WHERE poster_url LIKE '/v1/catalog/media/%'`);
    return { files: [...new Set(rows.map((r) => platformPosterName(String(r.u))).filter((n): n is string => !!n))] };
  });

  // Internal: apakah user memegang tiket aktif untuk event (akses siaran live bertiket).
  app.get('/internal/tickets/check', { preHandler: requireService }, async (req) => {
    const q = req.query as { event_id?: string; user_id?: string };
    if (!q.event_id || !q.user_id || !isUuid(q.event_id) || !isUuid(q.user_id)) return { valid: false };
    // Bandingkan uuid native (tanpa ::text) agar indeks (event_id, user_id) terpakai.
    const r = await db.one<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM tickets WHERE event_id = $1 AND user_id = $2 AND status IN ('VALID','CHECKED_IN')) AS ok`,
      [q.event_id, q.user_id],
    );
    return { valid: !!r?.ok };
  });

  app.get('/v1/ticketing/events/:idOrSlug', async (req) => {
    const e = await findEvent((req.params as any).idOrSlug);
    if (!e) throw notFound('Event');
    if (e.status === 'DRAFT') {
      if (!req.user) throw notFound('Event');
      try {
        assertStaff(req, e, true);
      } catch {
        throw notFound('Event');
      }
    }
    return detailOut(pool, e, isStaffOf(req, e));
  });

  // ---------------- Butuh login ----------------
  app.register(async (a) => {
    a.addHook('preHandler', requireAuth);

    // ---- Promotor: kelola event ----
    a.get('/v1/ticketing/orgs/:orgId/events', async (req) => {
      const { orgId } = req.params as { orgId: string };
      if (!staffCan(req.user, 'ticketing.manage')) assertOrg(req.user, orgId);
      const rows = await db.query(
        `${SUMMARY_SQL} WHERE e.org_id = $1 ORDER BY e.starts_at DESC`,
        [orgId],
      );
      const stats = await db.query(
        `SELECT e.id,
           (SELECT coalesce(sum(sold),0)::int FROM ticket_types t WHERE t.event_id = e.id) AS sold,
           (SELECT coalesce(sum(total),0) FROM orders o WHERE o.event_id = e.id AND o.status = 'PAID') AS revenue,
           (SELECT count(*)::int FROM checkins c WHERE c.event_id = e.id) AS checked_in
         FROM events e WHERE e.org_id = $1`,
        [orgId],
      );
      const by = new Map(stats.map((s) => [s.id, s]));
      return { data: rows.map((e) => ({ ...summaryOut(e), sold: by.get(e.id)?.sold ?? 0, revenue: by.get(e.id)?.revenue ?? 0, checked_in: by.get(e.id)?.checked_in ?? 0 })) };
    });

    a.post('/v1/ticketing/events', async (req, reply) => {
      const b = eventBody.parse(req.body);
      if (new Date(b.ends_at) <= new Date(b.starts_at)) throw badRequest('ends_at harus setelah starts_at');
      await assertNotSuspended(db, req.user!.sub);
      const m = assertOrg(req.user, b.org_id, ['OWNER', 'ADMIN', 'MEMBER']);
      if (m.type !== 'PROMOTOR' && m.type !== 'VENUE') throw forbidden('Hanya org promotor yang dapat membuat event');
      // Penjual tiket wajib KYC terverifikasi (mencegah event palsu menampung uang pembeli — audit go-live B3).
      if (!req.user!.kyc) throw forbidden('Verifikasi akun wajib sebelum membuat event bertiket. Ajukan di Pengaturan → Verifikasi akun.');
      assertSaleWindows(b.starts_at, b.ticket_types);
      b.poster_url = await assertPosterUsable(b.poster_url, { orgId: b.org_id, userId: req.user!.sub });
      const id = uuidv7();
      await db.tx(async (tx) => {
        const slug = await uniqueEventSlug(tx, b.title, b.city);
        await tx.query(
          `INSERT INTO events (id, slug, org_id, booking_id, title, description, city, venue_name, venue_address, starts_at, ends_at, poster_url, artist_ids, rules, created_by, maps_url)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [id, slug, b.org_id, b.booking_id ?? null, b.title, b.description, b.city, b.venue_name, b.venue_address, b.starts_at, b.ends_at, b.poster_url ?? null, [], b.rules ?? null, req.user!.sub, b.maps_url ?? null],
        );
        // Line-up baru hanya memuat artis yang sudah menyetujui (B3b #12); sisanya menunggu persetujuan.
        await syncLineup(tx, { id, title: b.title, city: b.city, starts_at: b.starts_at, artist_ids: [] }, b.artist_ids, { id: req.user!.sub, managed: managedArtistIds(req.user, 'write') });
        await insertTypes(tx, id, b.ticket_types);
        await audit(tx, { actorId: req.user!.sub, action: 'event.create', entity: 'event', entityId: id, data: { title: b.title, org_id: b.org_id } });
      });
      reply.status(201);
      return detailOut(pool, await findEvent(id), true);
    });

    a.patch('/v1/ticketing/events/:id', async (req) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertEditor(req, e);
      const b = patchOf(eventBody.omit({ org_id: true, ticket_types: true })).extend({ ticket_types: z.array(ticketTypeBody).max(20).optional() }).parse(req.body);
      if (e.status === 'CANCELLED' || e.status === 'COMPLETED') throw conflict(`Event berstatus ${e.status} tidak dapat diubah`);
      const startsAt = new Date(b.starts_at ?? e.starts_at);
      const endsAt = new Date(b.ends_at ?? e.ends_at);
      if (endsAt <= startsAt) throw badRequest('ends_at harus setelah starts_at');
      if (b.ticket_types) assertSaleWindows(startsAt, b.ticket_types);
      else if (e.status === 'DRAFT' && b.starts_at !== undefined)
        assertSaleWindows(startsAt, (await db.query(`SELECT sale_ends_at FROM ticket_types WHERE event_id = $1`, [e.id])).map((t: any, i: number) => ({ sale_ends_at: t.sale_ends_at })));
      // Hanya poster yang berubah yang diverifikasi (poster lama tetap sah walau berkasnya milik pengunggah lain).
      if (b.poster_url && b.poster_url !== e.poster_url) b.poster_url = await assertPosterUsable(b.poster_url, { orgId: e.org_id, userId: req.user!.sub });
      // Perubahan jadwal/venue setelah publish membuka masa refund penuh bagi pemegang tiket (refund.reschedule_opt_out_days).
      const rescheduled =
        e.status === 'PUBLISHED' &&
        ((b.starts_at !== undefined && startsAt.getTime() !== new Date(e.starts_at).getTime()) ||
          (b.venue_name !== undefined && b.venue_name !== e.venue_name) ||
          (b.city !== undefined && b.city !== e.city));
      await db.tx(async (tx) => {
        const cols = ['title', 'description', 'city', 'venue_name', 'venue_address', 'starts_at', 'ends_at', 'poster_url', 'maps_url', 'rules', 'booking_id'] as const;
        // Satu UPDATE untuk semua kolom: constraint ends_at > starts_at diperiksa terhadap nilai akhir (memindah event ke tanggal lain).
        const set = cols.filter((c) => c in b);
        if (set.length)
          await tx.query(`UPDATE events SET ${set.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [e.id, ...set.map((c) => (b as any)[c] ?? null)]);
        if (b.artist_ids)
          await syncLineup(tx, { id: e.id, title: b.title ?? e.title, city: b.city ?? e.city, starts_at: b.starts_at ?? e.starts_at, artist_ids: e.artist_ids }, b.artist_ids, { id: req.user!.sub, managed: managedArtistIds(req.user, 'write') });
        if (rescheduled) {
          await tx.query(`UPDATE events SET rescheduled_at = now() WHERE id = $1`, [e.id]);
          const days = settings.num('refund.reschedule_opt_out_days');
          const optOutUntil = days > 0 ? new Date(Math.min(Date.now() + days * 86_400_000, startsAt.getTime())).toISOString() : null;
          const holders = (await tx.query(`SELECT DISTINCT user_id FROM orders WHERE event_id = $1 AND status = 'PAID'`, [e.id])).rows.map((r) => r.user_id);
          for (let i = 0; i < holders.length; i += 1000)
            await publish(tx, 'ticketing.event.rescheduled', e.id, {
              eventId: e.id,
              title: b.title ?? e.title,
              startsAt: startsAt.toISOString(),
              venueName: b.venue_name ?? e.venue_name,
              city: b.city ?? e.city,
              optOutUntil,
              userIds: holders.slice(i, i + 1000),
            });
          await audit(tx, { actorId: req.user!.sub, action: 'event.reschedule', entity: 'event', entityId: e.id, data: { starts_at: b.starts_at, venue_name: b.venue_name, city: b.city, holders: holders.length } });
        }
        if (b.ticket_types) {
          if (e.status !== 'DRAFT') throw conflict('Kategori tiket hanya dapat diganti saat DRAFT');
          await tx.query(`DELETE FROM ticket_types WHERE event_id = $1`, [e.id]);
          await insertTypes(tx, e.id, b.ticket_types);
        }
      });
      return detailOut(pool, await findEvent(e.id), true);
    });

    // ---- Persetujuan line-up (B3b #12) ----
    // Promotor: status permintaan persetujuan artis untuk event miliknya.
    a.get('/v1/ticketing/events/:id/lineup', async (req) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertEditor(req, e);
      const rows = await db.query(
        `SELECT r.artist_id, a.name, r.status, r.requested_at, r.decided_at, r.note FROM event_artist_requests r LEFT JOIN artists a ON a.id = r.artist_id WHERE r.event_id = $1 ORDER BY r.requested_at`,
        [e.id],
      );
      return { approved: e.artist_ids, requests: rows.map((r) => ({ artist_id: r.artist_id, name: r.name ?? null, status: r.status, requested_at: r.requested_at, decided_at: r.decided_at, note: r.note })) };
    });

    // Artis/manajemen: daftar permintaan masuk untuk artis yang dikelolanya.
    a.get('/v1/ticketing/lineup-requests', async (req) => {
      const mine = managedArtistIds(req.user);
      if (!mine.length) return { data: [] };
      const rows = await db.query(
        `SELECT r.event_id, r.artist_id, ar.name AS artist_name, r.requested_at, e.title, e.slug, e.city, e.venue_name, e.starts_at, e.status AS event_status
         FROM event_artist_requests r JOIN events e ON e.id = r.event_id LEFT JOIN artists ar ON ar.id = r.artist_id
         WHERE r.artist_id = ANY($1::uuid[]) AND r.status = 'PENDING' AND e.status IN ('DRAFT','PUBLISHED') ORDER BY r.requested_at DESC LIMIT 100`,
        [mine],
      );
      return { data: rows };
    });

    const decideBody = z.object({ note: z.string().trim().max(500).optional() });
    a.post('/v1/ticketing/events/:id/lineup/:artistId/approve', async (req) => {
      const { id, artistId } = req.params as { id: string; artistId: string };
      if (!isUuid(id) || !isUuid(artistId)) throw notFound('Permintaan');
      assertActForArtist(req.user, artistId, 'write');
      return db.tx(async (tx) => {
        const e = (await tx.query(`SELECT * FROM events WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        const r = e && (await tx.query(`SELECT status FROM event_artist_requests WHERE event_id = $1 AND artist_id = $2`, [id, artistId])).rows[0];
        if (!e || !r) throw notFound('Permintaan');
        if (e.status === 'CANCELLED' || e.status === 'COMPLETED') throw conflict(`Event berstatus ${e.status}`);
        await tx.query(`DELETE FROM event_artist_requests WHERE event_id = $1 AND artist_id = $2`, [id, artistId]);
        await tx.query(`UPDATE events SET artist_ids = array_append(artist_ids, $2::uuid) WHERE id = $1 AND NOT ($2::uuid = ANY(artist_ids))`, [id, artistId]);
        // Follower diberi tahu SETELAH disetujui, hanya bila event sudah terbit (event DRAFT menotifikasi saat publish).
        if (e.status === 'PUBLISHED')
          await publish(tx, 'ticketing.event.artist_approved', `${id}:${artistId}`, { eventId: id, title: e.title, city: e.city, startsAt: new Date(e.starts_at).toISOString(), artistId, slug: e.slug });
        await audit(tx, { actorId: req.user!.sub, action: 'event.lineup.approve', entity: 'event', entityId: id, data: { artist_id: artistId } });
        return { status: 'APPROVED' };
      });
    });
    a.post('/v1/ticketing/events/:id/lineup/:artistId/decline', async (req) => {
      const { id, artistId } = req.params as { id: string; artistId: string };
      if (!isUuid(id) || !isUuid(artistId)) throw notFound('Permintaan');
      assertActForArtist(req.user, artistId, 'write');
      const b = decideBody.parse(req.body ?? {});
      await db.tx(async (tx) => {
        const r = await tx.query(
          `UPDATE event_artist_requests SET status = 'DECLINED', decided_by = $3, decided_at = now(), note = $4 WHERE event_id = $1 AND artist_id = $2 AND status = 'PENDING'`,
          [id, artistId, req.user!.sub, b.note ?? null],
        );
        if (!r.rowCount) throw notFound('Permintaan');
        await audit(tx, { actorId: req.user!.sub, action: 'event.lineup.decline', entity: 'event', entityId: id, data: { artist_id: artistId } });
      });
      return { status: 'DECLINED' };
    });

    a.post('/v1/ticketing/events/:id/publish', async (req) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertEditor(req, e);
      await assertNotSuspended(db, req.user!.sub);
      if (!req.user!.kyc) throw forbidden('Verifikasi akun wajib sebelum menerbitkan event bertiket.');
      if (e.status !== 'DRAFT') throw conflict(`Event berstatus ${e.status}`);
      const n = await db.one(`SELECT count(*)::int AS n FROM ticket_types WHERE event_id = $1`, [e.id]);
      if (!n?.n) throw unprocessable('Tambahkan minimal satu kategori tiket sebelum publish');
      await db.tx(async (tx) => {
        // Kondisional pada status: dua klik "Terbitkan" paralel tidak menerbitkan (dan menotifikasi follower) dua kali.
        const up = await tx.query(`UPDATE events SET status = 'PUBLISHED', published_at = now() WHERE id = $1 AND status = 'DRAFT'`, [e.id]);
        if (!up.rowCount) throw conflict('Event sudah diterbitkan');
        await publish(tx, 'ticketing.event.published', e.id, {
          eventId: e.id,
          title: e.title,
          city: e.city,
          startsAt: new Date(e.starts_at).toISOString(),
          artistIds: e.artist_ids,
          slug: e.slug,
        });
        await audit(tx, { actorId: req.user!.sub, action: 'event.publish', entity: 'event', entityId: e.id });
      });
      return detailOut(pool, await findEvent(e.id), true);
    });

    // ---- Pembatalan event (REQ-TIX-05): semua pembeli direfund penuh, termasuk biaya layanan ----
    a.post('/v1/ticketing/events/:id/cancel', async (req) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      // Super Admin boleh membatalkan (penipuan/keadaan darurat); admin lain tidak (audit go-live A1).
      if (!isSuperAdmin(req.user)) assertOrg(req.user, e.org_id, ['OWNER', 'ADMIN']);
      const b = z.object({ reason: z.string().trim().min(10, 'Jelaskan alasan pembatalan (min. 10 karakter)').max(1000) }).parse(req.body);
      if (e.status === 'CANCELLED') throw conflict('Event sudah dibatalkan');
      if (e.status === 'COMPLETED') throw conflict('Event sudah selesai — gunakan mediasi untuk sengketa');
      const result = await db.tx(async (tx) => {
        const locked = (await tx.query(`SELECT status FROM events WHERE id = $1 FOR UPDATE`, [e.id])).rows[0];
        if (locked.status === 'CANCELLED' || locked.status === 'COMPLETED') throw conflict(`Event berstatus ${locked.status}`);
        await tx.query(`UPDATE events SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [e.id, b.reason]);
        // Reservasi berjalan dihentikan; bila pembayarannya tetap masuk, consumer pembayaran me-refund otomatis.
        const held = await tx.query(`UPDATE orders SET status = 'CANCELLED' WHERE event_id = $1 AND status = 'RESERVED' RETURNING id`, [e.id]);
        for (const o of held.rows) await releaseReservation(tx, o.id);
        // Pemegang tiket (order PAID) ikut di payload agar notification memberi tahu mereka (#26), pola sama dengan reschedule.
        const holders = (await tx.query(`SELECT DISTINCT user_id FROM orders WHERE event_id = $1 AND status = 'PAID'`, [e.id])).rows.map((r) => r.user_id);
        await publish(tx, 'ticketing.event.cancelled', e.id, {
          eventId: e.id, orgId: e.org_id, title: e.title, reason: b.reason, userIds: holders, refundSlaDays: settings.num('refund.event_cancel_sla_days'),
        });
        const refunded = await refundCancelledOrders(tx, e.id, 500); // sisanya (event besar) diteruskan job refund-cancelled-events
        const paid = (await tx.query(`SELECT count(*)::int AS n FROM orders WHERE event_id = $1 AND status = 'PAID'`, [e.id])).rows[0].n;
        await audit(tx, { actorId: req.user!.sub, action: 'event.cancel', entity: 'event', entityId: e.id, data: { reason: b.reason, refunded, reservations_released: held.rowCount } });
        return { refunded, remaining: paid };
      });
      return { ...(await detailOut(pool, await findEvent(e.id))), refunds: { requested: result.refunded, queued: result.remaining, sla_days: settings.num('refund.event_cancel_sla_days') } };
    });

    // ---- Ruang tunggu: gabung/status antrean + pengaturan mode oleh admin (ADR-0005) ----
    waitingRoomRoutes(a, { db } as ServiceContext);

    // ---- Fan: order tiket (REQ-TIX-02) ----
    // Dua fase: (1) tx pendek reservasi kuota + order RESERVED tanpa invoice, (2) panggil finance DI LUAR tx
    // (lock ticket_types tidak ditahan selama HTTP), (3) tx pendek tempel invoice_id + simpan respons idempoten.
    a.post('/v1/ticketing/orders', async (req, reply) => {
      const b = z
        .object({
          event_id: z.string().uuid().transform((v) => v.toLowerCase()),
          // Huruf kecil: cocok dengan typeById (uuid dari Postgres) & urutan byte kunci baris (anti-deadlock).
          items: z.array(z.object({ ticket_type_id: z.string().uuid().transform((v) => v.toLowerCase()), quantity: z.number().int().min(1).max(20) })).min(1).max(10),
        })
        .parse(req.body);
      const key = req.headers['idempotency-key'] as string | undefined;
      if (!key) throw badRequest('Header Idempotency-Key wajib untuk operasi ini');
      const userId = req.user!.sub;
      await assertNotSuspended(db, userId); // akun ditangguhkan tidak boleh membeli tiket (#16)
      // Scope sama dengan idempotent() sebelumnya → rekaman lama tetap diputar ulang.
      const scope = `ticketing.order:${userId}`;
      const replay = (r: { status_code: number; response: any }) => {
        reply.header('Idempotent-Replayed', 'true').status(r.status_code);
        return r.response;
      };
      const stored = async (q: Q) =>
        (await q.query(`SELECT status_code, response FROM idempotency_keys WHERE scope = $1 AND key = $2`, [scope, key])).rows[0];
      // Duplikat paralel dengan key sama diserialkan per fase (lock dilepas saat commit — bukan selama HTTP).
      const lockKey = (tx: Client) => tx.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [scope, key]);

      const tm = { wait_pool: 0, p1: 0, invoice: 0, p3: 0, pool_waiting: (pool as any).waitingCount ?? 0 };
      const tStart = performance.now();
      const logTiming = (outcome: string) => {
        const t = Object.fromEntries(Object.entries(tm).map(([k, v]) => [k, Math.round(v)]));
        // Durasi per fase (ms) — field JSON untuk agregasi di produksi + ringkasan di teks pesan (log dev hanya menampilkan pesan). (#36)
        req.log.info({ event: 'order.timing', outcome, ...t }, `order.timing ${outcome} wait_pool=${t.wait_pool} p1=${t.p1} invoice=${t.invoice} p3=${t.p3} pool_waiting=${t.pool_waiting}`);
      };

      // Item digabung per kategori & diurutkan id: urutan kunci baris ticket_types konsisten antar order paralel (anti-deadlock).
      // Pembanding byte (bukan localeCompare) = urutan uuid di Postgres.
      const byId = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
      const mergedQty = new Map<string, number>();
      for (const it of b.items) mergedQty.set(it.ticket_type_id, (mergedQty.get(it.ticket_type_id) ?? 0) + it.quantity);
      const wanted = [...mergedQty].sort(([x], [y]) => byId(x, y));

      // Satu round-trip: rekaman idempoten + order lanjutan (retry) + event + kategori yang diminta. Hanya BACA tanpa kunci —
      // keputusan penentu (kuota, batas per akun) diambil ulang secara atomik di dalam tx fase 1.
      const lookup = async (q: Q) =>
        (
          await q.query(
            `SELECT
               (SELECT jsonb_build_object('status_code', k.status_code, 'response', k.response) FROM idempotency_keys k WHERE k.scope = $1 AND k.key = $2) AS stored,
               (SELECT to_jsonb(o) FROM orders o WHERE o.user_id = $3 AND o.idempotency_key = $2) AS existing,
               (SELECT jsonb_build_object('id', e.id, 'org_id', e.org_id, 'title', e.title, 'status', e.status, 'starts_at', e.starts_at, 'artist_ids', e.artist_ids)
                  FROM events e WHERE e.id = $4) AS event,
               coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'price', t.price, 'quota', t.quota, 'sold', t.sold, 'reserved', t.reserved,
                                'max_per_account', t.max_per_account, 'presale', t.presale, 'sale_starts_at', t.sale_starts_at, 'sale_ends_at', t.sale_ends_at,
                                'owned', coalesce((SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                                   WHERE o.user_id = $3 AND oi.ticket_type_id = t.id AND (o.status = 'PAID' OR (o.status = 'RESERVED' AND o.reserved_until > now()))), 0)))
                  FROM ticket_types t WHERE t.event_id = $4 AND t.id = ANY($5::uuid[])), '[]'::jsonb) AS types`,
            [scope, key, userId, b.event_id, wanted.map(([id]) => id)],
          )
        ).rows[0] as { stored: any; existing: any; event: any; types: any[] };

      const pre = await lookup(pool);
      if (pre.stored) return replay(pre.stored);
      // Ruang tunggu (ADR-0005): setelah replay (key sama selalu lolos), sebelum fase 1. Order lanjutan (`existing`) sudah melewati
      // gerbang saat dibuat. Saklar global mati → tanpa query tambahan.
      if (!pre.existing && (await waitingRoomGate(pool, b.event_id, userId))) throw waitingRoomError(req, b.event_id);

      // Info untuk invoice & respons dari memori fase 1 (tanpa SELECT join tambahan); null pada jalur lanjutan (order sudah ada).
      let ctx: { event: { id: string; org_id: string; title: string }; items: { ticket_type_id: string; name: string; quantity: number; price: number }[] } | null = null;
      // Order lanjutan (retry setelah fase 1 sukses) tidak perlu tx fase 1 sama sekali.
      let p1: { order: any; fresh: boolean } | { free: any } | { replay: any };
      if (pre.existing) {
        p1 = { order: pre.existing, fresh: false };
      } else {
        // ---- Validasi tanpa kunci (snapshot) ----
        const e = pre.event;
        if (!e || e.status !== 'PUBLISHED') throw notFound('Event');
        if (new Date(e.starts_at) < new Date()) throw unprocessable('Penjualan tiket untuk event ini sudah ditutup');
        const typeById = new Map(pre.types.map((t) => [t.id as string, t]));
        const now = new Date();
        for (const [typeId] of wanted) {
          const t = typeById.get(typeId);
          if (!t) throw badRequest('Kategori tiket tidak valid');
          if (t.sale_starts_at && new Date(t.sale_starts_at) > now) throw unprocessable(`Penjualan ${t.name} belum dibuka`);
          if (t.sale_ends_at && new Date(t.sale_ends_at) <= now) throw unprocessable(`Penjualan ${t.name} sudah ditutup`);
        }
        // Presale (#26): kategori presale hanya untuk pengikut salah satu artis line-up. Diperiksa SEBELUM tx fase 1
        // (fase 1 tanpa panggilan keluar); kegagalan library → presale ditolak (gagal tertutup), kategori lain tidak terdampak.
        const presaleType = wanted.map(([id]) => typeById.get(id)).find((t) => t.presale);
        if (presaleType) {
          const artistIds: string[] = e.artist_ids ?? [];
          let eligible = false;
          if (artistIds.length) {
            try {
              const r = await callService<{ following: string[] }>('ticketing', 'library', `/internal/follows?user_id=${userId}&artist_ids=${artistIds.join(',')}`);
              eligible = r.following.length > 0;
            } catch (err) {
              req.log.warn({ err: (err as Error).message }, 'cek follower presale gagal');
            }
          }
          if (!eligible) throw forbidden(`${presaleType.name} khusus pengikut artis di line-up — ikuti artisnya untuk ikut presale`);
        }
        // Batas per akun dicek SEBELUM kuota (urutan galat sama dengan sebelumnya: 422 lebih dulu dari 409). Snapshot; yang
        // otoritatif dicek ulang di tx di bawah advisory akun.
        for (const [typeId, qty] of wanted) {
          const t = typeById.get(typeId);
          if (Number(t.owned) + qty > t.max_per_account) throw unprocessable(`Maksimal ${t.max_per_account} tiket ${t.name} per akun`);
        }
        // Pra-cek cepat sisa kuota → 409 tanpa kunci & tanpa tx (perebutan kuota habis tidak membebani DB). Bukan penentu: yang
        // menentukan adalah UPDATE bersyarat di dalam tx.
        for (const [typeId, qty] of wanted) {
          const t = typeById.get(typeId);
          if (Number(t.quota) - Number(t.sold) - Number(t.reserved) < qty) throw conflict(`Tiket ${t.name} habis atau sisa kuota tidak cukup`);
        }
        const items = wanted.map(([typeId, qty]) => {
          const t = typeById.get(typeId);
          return { ticket_type_id: typeId, name: t.name as string, quantity: qty, price: Number(t.price) };
        });
        ctx = { event: { id: e.id, org_id: e.org_id, title: e.title }, items };

        // ---- Fase 1: reservasi atomik (tanpa panggilan keluar) ----
        // Urutan kunci TETAP: (1) advisory Idempotency-Key → (2) advisory akun → (3) baris ticket_types terurut id (UPDATE terakhir,
        // ditahan sesingkat mungkin sampai COMMIT). Serialisasi batas per akun memakai (2), bukan kunci baris kategori.
        let tTx0 = 0;
        try {
          p1 = await db.tx(async (tx) => {
            tm.wait_pool = performance.now() - tStart; // antre koneksi pool + BEGIN
            tTx0 = performance.now();
            await lockKey(tx);
            const inTx = await lookup(tx); // duplikat paralel yang sudah ter-commit; hanya stored/existing yang dipakai
            if (inTx.stored) return { replay: inTx.stored };
            if (inTx.existing) return { order: inTx.existing, fresh: false };
            // Batas per akun (REQ-TIX-01): order paralel akun yang sama diserialkan di sini, sehingga hitungan kepemilikan di bawah
            // selalu melihat order lain yang sudah ter-commit (tanpa ini keduanya lolos).
            await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ticketing.acct'), hashtext($1))`, [userId]);
            const owned = new Map<string, number>(
              (
                await tx.query(
                  `SELECT oi.ticket_type_id, sum(oi.quantity)::int AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id
                   WHERE o.user_id = $1 AND oi.ticket_type_id = ANY($2::uuid[]) AND (o.status = 'PAID' OR (o.status = 'RESERVED' AND o.reserved_until > now()))
                   GROUP BY oi.ticket_type_id`,
                  [userId, items.map((i) => i.ticket_type_id)],
                )
              ).rows.map((r) => [r.ticket_type_id, r.n] as [string, number]),
            );
            for (const it of items) {
              const t = typeById.get(it.ticket_type_id);
              if ((owned.get(it.ticket_type_id) ?? 0) + it.quantity > t.max_per_account) throw unprocessable(`Maksimal ${t.max_per_account} tiket ${t.name} per akun`);
            }
            const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
            const orderId = uuidv7();
            const reservedUntil = new Date(Date.now() + RESERVATION_MINUTES * 60_000);
            const o = (
              await tx.query(
                `INSERT INTO orders (id, event_id, user_id, holder_name, total, reserved_until, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
                [orderId, e.id, userId, req.user!.name ?? 'Pemegang tiket', total, reservedUntil, key],
              )
            ).rows[0];
            await tx.query(
              `INSERT INTO order_items (order_id, ticket_type_id, quantity, price) SELECT $1, * FROM unnest($2::uuid[], $3::int[], $4::bigint[])`,
              [orderId, items.map((i) => i.ticket_type_id), items.map((i) => i.quantity), items.map((i) => i.price)],
            );
            // Order gratis (semua kategori Rp 0): tidak ada uang berpindah → tanpa invoice/payment gateway/jurnal ledger. Kuota
            // langsung `sold` (bersyarat, tanpa melewati `reserved`); tiket terbit dalam transaksi ini & respons disimpan untuk replay.
            const free = total === 0;
            // Status event dikunci FOR SHARE SEBELUM kategori (urutan events → ticket_types sama dengan cancel/ubah event): cancel
            // yang sedang berjalan menunggu kita, atau kita melihat CANCELLED setelah ia commit → tidak ada reservasi baru di event batal.
            const ev = (await tx.query(`SELECT status, starts_at < now() AS started FROM events WHERE id = $1 FOR SHARE`, [e.id])).rows[0];
            if (!ev || ev.status !== 'PUBLISHED') throw notFound('Event');
            if (ev.started) throw unprocessable('Penjualan tiket untuk event ini sudah ditutup');
            // Reservasi atomik TERAKHIR, per kategori terurut id: tidak pernah oversell. Harga, jendela jual, batas per akun &
            // presale ikut dijaga terhadap snapshot (organizer bisa mengubahnya setelah snapshot; 0 baris → 409, klien memuat ulang).
            for (const it of items) {
              const t = typeById.get(it.ticket_type_id);
              const ok = await tx.query(
                `UPDATE ticket_types SET ${free ? 'sold = sold + $2' : 'reserved = reserved + $2'}
                 WHERE id = $1 AND sold + reserved + $2 <= quota AND price = $3
                   AND max_per_account = $4 AND presale = $5
                   AND (sale_starts_at IS NULL OR sale_starts_at <= now()) AND (sale_ends_at IS NULL OR sale_ends_at > now()) RETURNING id`,
                [it.ticket_type_id, it.quantity, it.price, t.max_per_account, t.presale],
              );
              if (!ok.rowCount) throw conflict(`Tiket ${it.name} habis atau sisa kuota tidak cukup (atau harga/aturan penjualan baru saja berubah)`);
            }
            if (free) {
              const paid = await issueTickets(tx, o, items.map((l) => ({ ticket_type_id: l.ticket_type_id, quantity: l.quantity })));
              const body = { order: await orderOut(tx, paid, items), invoice: null };
              await tx.query(`INSERT INTO idempotency_keys (scope, key, status_code, response) VALUES ($1,$2,201,$3) ON CONFLICT DO NOTHING`, [scope, key, JSON.stringify(body)]);
              return { free: body };
            }
            return { order: o, fresh: true };
          });
        } catch (err) {
          tm.p1 = performance.now() - tTx0;
          logTiming(err instanceof HttpError ? `rejected_${err.status}` : 'error');
          throw err;
        }
        tm.p1 = performance.now() - tTx0;
      }
      if ('replay' in p1) return replay(p1.replay);
      if ('free' in p1) {
        reply.status(201);
        return p1.free;
      }
      const o = p1.order;
      // Order lama yang sudah dilepas tanpa invoice tidak boleh dibuatkan tagihan baru.
      if (!o.invoice_id && o.status !== 'RESERVED') throw conflict('Reservasi order ini sudah tidak berlaku, silakan buat order baru');
      // RESERVED yang tenggatnya lewat (belum sempat dilepas expireJob) = kedaluwarsa: tidak boleh dibuatkan invoice baru.
      if (o.status === 'RESERVED' && new Date(o.reserved_until).getTime() <= Date.now()) throw conflict('Reservasi order ini sudah tidak berlaku, silakan buat order baru');

      // ---- Fase 2: invoice di finance (di luar tx; idempoten per order id) ----
      let invoice: any;
      const tInv = performance.now();
      try {
        invoice = await requestInvoice(pool, o, ctx ? { event_id: ctx.event.id, org_id: ctx.event.org_id, title: ctx.event.title, lines: ctx.items.map((i) => `${i.quantity}× ${i.name}`).join(', ') } : undefined);
        tm.invoice = performance.now() - tInv;
      } catch (err) {
        tm.invoice = performance.now() - tInv;
        logTiming('invoice_failed');
        const status = err instanceof HttpError ? err.status : 0;
        // Timeout (504) bersifat ambigu: finance mungkin sudah membuat invoice. Reservasi dipertahankan —
        // klien mengulang dengan Idempotency-Key yang sama, atau job pemulihan menempelkan invoice (idempoten per order id).
        if (status === 504) {
          req.log.warn({ orderId: o.id }, 'invoice timeout — reservasi dipertahankan untuk pemulihan');
          throw new HttpError(503, 'Service Unavailable', 'Layanan pembayaran lambat merespons. Reservasimu aman — coba lagi sebentar.', {
            order_id: o.id,
            retry_after_s: 5,
          });
        }
        // Gagal pasti (tidak terjangkau / ditolak): hanya pembuat order yang melepas reservasi.
        if (p1.fresh) await db.tx((tx) => releasePendingOrder(tx, o.id, 'CANCELLED'));
        req.log.warn({ err: (err as Error)?.message, orderId: o.id }, 'gagal membuat invoice — reservasi dilepas');
        const upstream4xx = status > 0 && status < 500;
        throw new HttpError(
          upstream4xx ? 502 : 503,
          upstream4xx ? 'Bad Gateway' : 'Service Unavailable',
          'Layanan pembayaran sedang tidak tersedia; reservasi tiket dibatalkan. Silakan coba lagi.',
          { order_id: o.id },
        );
      }

      // ---- Fase 3: tempel invoice_id + simpan respons final untuk replay ----
      const tP3 = performance.now();
      return db.tx(async (tx) => {
        await lockKey(tx);
        const again = await stored(tx);
        if (again) return replay(again);
        // Tempel invoice dengan satu UPDATE bersyarat (status guard); hanya bila 0 baris baca ulang untuk memutuskan
        // (sudah terpasang oleh pemulihan/retry → lanjut; sudah dilepas → 409).
        let cur = (await tx.query(`UPDATE orders SET invoice_id = $2 WHERE id = $1 AND status = 'RESERVED' AND invoice_id IS NULL AND reserved_until > now() RETURNING *`, [o.id, invoice.id])).rows[0];
        if (!cur) {
          cur = (await tx.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [o.id])).rows[0];
          if (!cur.invoice_id) throw conflict('Reservasi order ini sudah tidak berlaku, silakan buat order baru');
        }
        const body = { order: await orderOut(tx, cur, ctx?.items), invoice };
        await tx.query(`INSERT INTO idempotency_keys (scope, key, status_code, response) VALUES ($1,$2,201,$3) ON CONFLICT DO NOTHING`, [
          scope,
          key,
          JSON.stringify(body),
        ]);
        reply.status(201);
        return body;
      }).finally(() => {
        tm.p3 = performance.now() - tP3;
        logTiming('created');
      });
    });

    a.get('/v1/ticketing/orders/:id', async (req) => {
      const o = await db.one(`SELECT * FROM orders WHERE id = $1`, [(req.params as any).id]);
      if (!o || (o.user_id !== req.user!.sub && !staffCan(req.user, 'finance.view'))) throw notFound('Order');
      return orderOut(pool, o);
    });

    // ---- Refund atas permintaan pembeli (REQ-TIX-05) ----
    async function refundQuote(q: Q, o: any) {
      const ev = (await q.query(`SELECT status, starts_at, rescheduled_at FROM events WHERE id = $1`, [o.event_id])).rows[0];
      const checkedIn = (await q.query(`SELECT 1 FROM tickets WHERE order_id = $1 AND status = 'CHECKED_IN' LIMIT 1`, [o.id])).rows.length > 0;
      if (o.status !== 'PAID' || o.refund_status) return { eligible: false, escrowPct: 0, refundFee: false, message: o.refund_status ? 'Refund untuk order ini sudah diajukan.' : 'Order belum dibayar.' };
      if (ev.status !== 'PUBLISHED') return { eligible: false, escrowPct: 0, refundFee: false, message: ev.status === 'CANCELLED' ? 'Event dibatalkan — refund diproses otomatis.' : 'Event sudah selesai.' };
      return quoteTicketRefund({ startsAt: new Date(ev.starts_at), rescheduledAt: ev.rescheduled_at ? new Date(ev.rescheduled_at) : null, checkedIn }, refundPolicy());
    }
    const quoteOut = (o: any, q: Awaited<ReturnType<typeof refundQuote>>) => ({
      eligible: q.eligible,
      reason: 'reason' in q ? (q.reason ?? null) : null,
      pct: q.escrowPct,
      refund_fee: q.refundFee,
      // Ticketing tidak memungut biaya layanan terpisah: perkiraan = porsi dari total; nominal pasti dari finance.
      amount: q.eligible ? Math.floor((Number(o.total) * Math.round(q.escrowPct * 100)) / 10000) : 0,
      deadline: 'deadline' in q ? (q.deadline ?? null) : null,
      message: q.message,
    });

    a.get('/v1/ticketing/orders/:id/refund', async (req) => {
      const o = await db.one(`SELECT * FROM orders WHERE id = $1`, [(req.params as any).id]);
      if (!o || o.user_id !== req.user!.sub) throw notFound('Order');
      return quoteOut(o, await refundQuote(pool, o));
    });

    a.post('/v1/ticketing/orders/:id/refund', async (req) => {
      const id = (req.params as any).id;
      return db.tx(async (tx) => {
        const o = (await tx.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!o || o.user_id !== req.user!.sub) throw notFound('Order');
        const q = await refundQuote(tx, o);
        if (!q.eligible || !('reason' in q) || !q.reason) throw conflict(q.message);
        await requestRefund(tx, o, { escrowPct: q.escrowPct, refundFee: q.refundFee, reason: q.reason });
        await audit(tx, { actorId: req.user!.sub, action: 'ticket.refund.request', entity: 'order', entityId: o.id, data: { reason: q.reason, pct: q.escrowPct } });
        return orderOut(tx, (await tx.query(`SELECT * FROM orders WHERE id = $1`, [o.id])).rows[0]);
      });
    });

    // ---- Back office: antrean & keputusan refund ----
    a.get('/v1/admin/ticketing/refunds', { preHandler: requirePermission('finance.view') }, async (req) => {
      const { status } = z.object({ status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REVIEW']).optional() }).parse(req.query);
      const rows = await db.query(
        `SELECT o.*, e.title AS event_title, e.starts_at AS event_starts_at, e.status AS event_status FROM orders o JOIN events e ON e.id = o.event_id
         WHERE o.refund_status IS NOT NULL ${status ? 'AND o.refund_status = $1' : ''}
         ORDER BY (o.refund_status IN ('REVIEW','FAILED')) DESC, o.refund_requested_at DESC LIMIT 200`,
        status ? [status] : [],
      );
      const counts = await db.query(`SELECT refund_status AS status, count(*)::int AS n FROM orders WHERE refund_status IS NOT NULL GROUP BY 1`);
      return {
        data: rows.map((o) => ({
          order_id: o.id,
          user_id: o.user_id,
          holder_name: o.holder_name,
          total: Number(o.total),
          order_status: o.status,
          event: { id: o.event_id, title: o.event_title, starts_at: o.event_starts_at, status: o.event_status },
          note: o.refund_note,
          refund: refundOut(o),
        })),
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      };
    });

    a.post('/v1/admin/ticketing/orders/:id/refund', { preHandler: requirePermission('finance.refund') }, async (req) => {
      const b = z
        .object({ pct: z.number().min(0).max(100), refund_fee: z.boolean(), note: z.string().trim().min(5, 'Catat alasan keputusan (min. 5 karakter)').max(1000) })
        .parse(req.body);
      return db.tx(async (tx) => {
        const o = (await tx.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [(req.params as any).id])).rows[0];
        if (!o) throw notFound('Order');
        // Order PAID biasa, atau pembayaran terlambat yang menunggu keputusan (REVIEW).
        if (!(o.status === 'PAID' && !o.refund_status) && o.refund_status !== 'REVIEW') throw conflict('Order ini tidak dalam status yang dapat direfund');
        const reason: TicketRefundReason = o.refund_status === 'REVIEW' ? (o.refund_reason ?? 'late_payment') : 'admin';
        await requestRefund(tx, o, { escrowPct: b.pct, refundFee: b.refund_fee, reason, note: b.note });
        await audit(tx, { actorId: req.user!.sub, action: 'ticket.refund.admin', entity: 'order', entityId: o.id, data: b });
        return orderOut(tx, (await tx.query(`SELECT * FROM orders WHERE id = $1`, [o.id])).rows[0]);
      });
    });

    a.get('/v1/ticketing/tickets/mine', async (req) => {
      const rows = await db.query(
        `SELECT tk.id, tk.status, tk.holder_name, tk.event_id, tk.order_id, tt.name AS type_name, c.checked_in_at,
                o.refund_status, o.refund_reason, o.refund_pct, o.refund_amount, o.refund_requested_at, o.refunded_at
         FROM tickets tk JOIN ticket_types tt ON tt.id = tk.ticket_type_id JOIN orders o ON o.id = tk.order_id LEFT JOIN checkins c ON c.ticket_id = tk.id
         WHERE tk.user_id = $1 ORDER BY tk.created_at DESC`,
        [req.user!.sub],
      );
      const evIds = [...new Set(rows.map((r) => r.event_id))];
      const evs = evIds.length ? await db.query(`${SUMMARY_SQL} WHERE e.id = ANY($1)`, [evIds]) : [];
      const em = new Map(evs.map((e) => [e.id, summaryOut(e)]));
      return {
        data: rows
          .map((r) => ({ id: r.id, order_id: r.order_id, event: em.get(r.event_id), type_name: r.type_name, status: r.status, holder_name: r.holder_name, checked_in_at: r.checked_in_at, refund: refundOut(r) }))
          .sort((x, y) => +new Date(x.event!.starts_at) - +new Date(y.event!.starts_at)),
      };
    });

    // QR berputar tiap 15 dtk — screenshot jadi tak berguna (REQ-TIX-02)
    a.get('/v1/ticketing/tickets/:id/qr', async (req) => {
      const t = await db.one(`SELECT * FROM tickets WHERE id = $1`, [(req.params as any).id]);
      if (!t || t.user_id !== req.user!.sub) throw notFound('Tiket');
      if (t.status !== 'VALID') throw conflict(t.status === 'CHECKED_IN' ? 'Tiket sudah dipakai check-in' : 'Tiket tidak berlaku');
      const now = Date.now();
      const expiresIn = QR_STEP_SECONDS - (Math.floor(now / 1000) % QR_STEP_SECONDS);
      return { payload: `RAVE1.${t.id}.${rotatingCode(ticketGateKey(t.secret), now)}`, expires_in: expiresIn };
    });

    // ---- Check-in gate (REQ-TIX-04): anti duplikasi multi-gate ----
    a.post('/v1/ticketing/checkin', async (req) => {
      const b = z.object({ event_id: z.string().uuid(), payload: z.string().min(5).max(200), gate: z.string().min(1).max(40) }).parse(req.body);
      const e = await findEvent(b.event_id);
      if (!e) throw notFound('Event');
      assertStaff(req, e);
      if (e.status !== 'PUBLISHED') throw conflict(e.status === 'COMPLETED' ? 'Event sudah selesai' : `Event berstatus ${e.status}`);
      const r = await db.tx((tx) => checkinOne(tx, { event: e, payload: b.payload, gate: b.gate, userId: req.user!.sub }));
      const { replayed: _r, ...out } = r;
      return out;
    });

    // ---- Check-in offline (#26 tahap 2) ----
    // Paket untuk perangkat gate: kunci gerbang per tiket (turunan, bukan secret) + status, agar QR berputar bisa
    // divalidasi tanpa jaringan. Hanya staf event; setiap unduhan dicatat. Berlaku sampai 6 jam setelah event selesai.
    a.get('/v1/ticketing/events/:id/checkin-pack', async (req, reply) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertStaff(req, e);
      // Nama pemegang & kunci gerbang seluruh tiket: keanggotaan dibaca ulang dari IAM (token bisa basi ≤ 15 mnt setelah dikeluarkan).
      assertOrg(await freshAuthUser('ticketing', req.user!), e.org_id);
      if (e.status !== 'PUBLISHED') throw conflict(`Event berstatus ${e.status}`);
      const rows = (
        await db.query(
          `SELECT tk.id, tk.secret, tk.holder_name, tk.status, tt.name AS type_name, c.checked_in_at, c.gate
           FROM tickets tk JOIN ticket_types tt ON tt.id = tk.ticket_type_id LEFT JOIN checkins c ON c.ticket_id = tk.id
           WHERE tk.event_id = $1 AND tk.status IN ('VALID','CHECKED_IN') ORDER BY tk.id LIMIT ${CHECKIN_PACK_MAX + 1}`,
          [e.id],
        )
      );
      if (rows.length > CHECKIN_PACK_MAX) throw unprocessable(`Paket offline maksimal ${CHECKIN_PACK_MAX} tiket per event`);
      const validUntil = new Date(new Date(e.ends_at).getTime() + 6 * 3600_000);
      await db.query(`INSERT INTO checkin_packs (event_id, downloaded_by, tickets, valid_until, ip) VALUES ($1,$2,$3,$4,$5)`, [e.id, req.user!.sub, rows.length, validUntil, req.ip]);
      await audit(db, { actorId: req.user!.sub, action: 'checkin.pack.download', entity: 'event', entityId: e.id, data: { tickets: rows.length }, ip: req.ip });
      reply.header('cache-control', 'no-store');
      return {
        v: 1,
        event_id: e.id,
        generated_at: new Date().toISOString(),
        valid_until: validUntil.toISOString(),
        step_seconds: QR_STEP_SECONDS,
        tickets: rows.map((t) => ({
          id: t.id, k: ticketGateKey(t.secret), holder_name: t.holder_name, type_name: t.type_name, status: t.status, checked_in_at: t.checked_in_at, gate: t.gate,
        })),
      };
    });

    // Sinkronisasi antrean scan offline: tiap scan divalidasi pada waktu scan perangkat, idempoten per client_id.
    // Hasil per scan dikembalikan; DUPLICATE = konflik (tiket sudah masuk lewat gate lain/lebih dulu).
    a.post('/v1/ticketing/events/:id/checkin-sync', async (req) => {
      const b = z
        .object({
          device_id: z.string().min(4).max(80),
          scans: z
            .array(z.object({ client_id: z.string().min(8).max(80), payload: z.string().min(5).max(200), gate: z.string().min(1).max(40), scanned_at: z.string().datetime({ offset: true }) }))
            .min(1)
            .max(500),
        })
        .parse(req.body);
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertStaff(req, e);
      if (e.status !== 'PUBLISHED' && e.status !== 'COMPLETED') throw conflict(`Event berstatus ${e.status}`);
      const results = [];
      for (const sc of b.scans) {
        const r = await db.tx((tx) =>
          checkinOne(tx, { event: e, payload: sc.payload, gate: sc.gate, userId: req.user!.sub, scannedAt: new Date(sc.scanned_at), clientId: sc.client_id, deviceId: b.device_id }),
        );
        results.push({ client_id: sc.client_id, ...r });
      }
      const conflicts = results.filter((r) => r.reason === 'DUPLICATE').length;
      if (conflicts) req.log.warn({ eventId: e.id, device: b.device_id, conflicts }, 'check-in offline: tiket sudah masuk lewat gate lain');
      return { results, accepted: results.filter((r) => r.ok).length, conflicts };
    });

    a.get('/v1/ticketing/events/:id/checkin-stats', async (req) => {
      const e = await findEvent((req.params as any).id);
      if (!e) throw notFound('Event');
      assertStaff(req, e);
      const sold = await db.one(`SELECT count(*)::int AS n FROM tickets WHERE event_id = $1 AND status <> 'REFUNDED'`, [e.id]);
      const gates = await db.query(`SELECT gate, count(*)::int AS count FROM checkins WHERE event_id = $1 GROUP BY gate ORDER BY gate`, [e.id]);
      const fails = await db.one(`SELECT count(*)::int AS n FROM scan_attempts WHERE event_id = $1 AND NOT ok`, [e.id]);
      return { sold: sold?.n ?? 0, checked_in: gates.reduce((s, g) => s + g.count, 0), by_gate: gates, rejected_scans: fails?.n ?? 0 };
    });
  });
}

async function insertTypes(tx: Client, eventId: string, types: z.infer<typeof ticketTypeBody>[]) {
  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    await tx.query(
      `INSERT INTO ticket_types (id, event_id, name, price, quota, max_per_account, sale_starts_at, sale_ends_at, presale, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [uuidv7(), eventId, t.name, t.price, t.quota, t.max_per_account, t.sale_starts_at ?? null, t.sale_ends_at ?? null, t.presale ?? false, i],
    );
  }
}
