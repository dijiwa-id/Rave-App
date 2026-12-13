// Ruang tunggu penjualan tiket (#36 tahap B, ADR-0005). Seluruh status di Postgres: urutan & izin masuk bertahan saat restart
// dan konsisten antar replika. Gerbang order hanya MEMBACA satu baris terindeks; uang tidak pernah disentuh di sini.
import type { FastifyInstance } from 'fastify';
import { audit, conflict, nextCursor, notFound, pageParams, reqLocale, requirePermission, settings, unprocessable, z, assertNotSuspended, type Job, type ServiceContext } from '@rave/service-kit';
import type { Q } from './shared.js';

export type WaitingRoomMode = 'auto' | 'on' | 'off';
export type QueueStatus = 'waiting' | 'admitted' | 'expired' | 'sold_out' | 'inactive' | 'not_joined';

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** Posisi dilaporkan persis sampai batas ini; di atasnya berupa estimasi (dibulatkan). Menjaga biaya per poll tetap kecil. */
export const EXACT_POSITION_MAX = 1_000;
/** Posisi di atas ini: jarak poll minimum (dtk) — posisi jauh tidak perlu sering ditanya. */
const FAR_POSITION = 5_000;
const FAR_RETRY_MIN_S = 15;
/** Entri kedaluwarsa / milik event usai dibersihkan setelah selang ini. */
const RETENTION = '1 day';
/** Selang job admit & batas "utang waktu" agar lonjakan tick terlambat tidak menjadi semburan izin masuk. */
export const ADMIT_TICK_MS = 5_000;
const ADMIT_ELAPSED_CAP_S = 10;

export interface RoomSettings {
  enabled: boolean;
  threshold: number;
  perMinute: number;
  admissionMinutes: number;
}
export const roomSettings = (): RoomSettings => ({
  enabled: settings.bool('ticketing.waiting_room_enabled'),
  threshold: settings.num('ticketing.waiting_room_quota_threshold'),
  perMinute: settings.num('ticketing.waiting_room_admit_per_minute'),
  admissionMinutes: settings.num('ticketing.waiting_room_admission_minutes'),
});

/**
 * Aturan aktif (murni): saklar global mati → tidak ada antrean (saklar utama / kill switch). Menyala → 'on' selalu aktif,
 * 'off' tidak pernah, 'auto' aktif bila total kuota >= ambang.
 */
export function waitingRoomActive(mode: string, totalQuota: number, s: Pick<RoomSettings, 'enabled' | 'threshold'> = roomSettings()): boolean {
  if (!s.enabled) return false;
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return totalQuota >= s.threshold;
}

/** Pesan galat gerbang (sesuai Accept-Language). */
export const WAITING_ROOM_MESSAGE = {
  id: 'Event ini memakai ruang tunggu. Masuk antrean dulu untuk mendapatkan giliran membeli.',
  en: 'This event uses a waiting room. Join the queue first to get your turn to buy.',
} as const;

interface RoomInfo {
  status: string;
  mode: WaitingRoomMode;
  total_quota: number;
  remaining: number;
  sale_open: boolean;
  started: boolean;
  entry_admitted_at: Date | null;
  entry_expires_at: Date | null;
  entry_valid: boolean;
  entry_rank: number | null;
}

/** Satu query terindeks: status event, agregat kuota, dan baris antrean akun. null bila event tidak ada. */
async function loadRoom(q: Q, eventId: string, userId: string | null): Promise<RoomInfo | null> {
  const r = await q.query(
    `SELECT e.status, e.waiting_room AS mode, (e.starts_at <= now()) AS started,
            coalesce((SELECT sum(t.quota) FROM ticket_types t WHERE t.event_id = e.id), 0)::bigint AS total_quota,
            coalesce((SELECT sum(t.quota - t.sold - t.reserved) FROM ticket_types t WHERE t.event_id = e.id), 0)::bigint AS remaining,
            coalesce((SELECT bool_or(t.sale_starts_at IS NULL OR t.sale_starts_at <= now()) FROM ticket_types t WHERE t.event_id = e.id), false) AS sale_open,
            w.admitted_at AS entry_admitted_at, w.expires_at AS entry_expires_at,
            (w.admitted_at IS NOT NULL AND w.expires_at > now()) AS entry_valid, w.rank AS entry_rank
     FROM events e LEFT JOIN waiting_room_entries w ON w.event_id = e.id AND w.user_id = $2
     WHERE e.id = $1`,
    [eventId, userId],
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    ...x,
    started: !!x.started,
    total_quota: Number(x.total_quota),
    remaining: Number(x.remaining),
    entry_valid: !!x.entry_valid,
    entry_rank: x.entry_rank == null ? null : Number(x.entry_rank),
  };
}

/**
 * Gerbang order: null = lolos, selain itu akun harus mengantre dulu. Saklar global mati → tanpa query. Event tak dikenal /
 * tidak terbit → lolos (validasi order yang menolaknya dengan galat yang semestinya).
 */
export async function waitingRoomGate(q: Q, eventId: string, userId: string): Promise<null | { queue_url: string }> {
  if (!settings.bool('ticketing.waiting_room_enabled')) return null;
  const r = await q.query(
    `SELECT e.waiting_room AS mode, e.status,
            (SELECT coalesce(sum(t.quota), 0) FROM ticket_types t WHERE t.event_id = e.id)::bigint AS total_quota,
            EXISTS (SELECT 1 FROM waiting_room_entries w WHERE w.event_id = e.id AND w.user_id = $2 AND w.admitted_at IS NOT NULL AND w.expires_at > now()) AS ok
     FROM events e WHERE e.id = $1`,
    [eventId, userId],
  );
  const x = r.rows[0];
  if (!x || x.status !== 'PUBLISHED') return null;
  if (!waitingRoomActive(x.mode, Number(x.total_quota))) return null;
  if (x.ok) return null;
  return { queue_url: `/v1/ticketing/events/${eventId}/queue` };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// ---- Estimasi posisi di atas EXACT_POSITION_MAX: kuantil rank dihitung job admit (refreshEstimate) & disimpan di waiting_rooms ----
// Dipilih ketimbang cache di memori: satu penghitung per event (dikunci SKIP LOCKED), semua replika membaca satu baris PK;
// request poll tidak pernah menjalankan agregasi berat → tidak ada stampede saat cache habis.
async function estimatePosition(q: Q, eventId: string, rank: number, ahead: number): Promise<number> {
  const c = (await q.query(`SELECT queue_total, queue_bounds FROM waiting_rooms WHERE event_id = $1`, [eventId])).rows[0];
  const floor = Math.max(EXACT_POSITION_MAX + 1, ahead + 1);
  if (!c || !c.queue_total || !c.queue_bounds?.length) return Math.ceil(floor / 100) * 100; // estimasi belum ada: batas bawah yang jujur
  // Jumlah batas kuantil yang < rank = persentil; posisi ≈ persentil × total, dibulatkan ke ratusan, tidak di bawah batas eksak.
  const below = (c.queue_bounds as number[]).filter((b) => Number(b) < rank).length;
  return Math.max(floor, Math.round((((below + 0.5) / 100) * Number(c.queue_total)) / 100) * 100);
}

/**
 * Hitung ulang kuantil antrean (dipanggil job tiap tick di dalam tx; mengunci baris waiting_rooms dengan SKIP LOCKED sehingga
 * hanya satu replika yang menghitung). Antrean ≤ batas eksak → estimasi dibuang (tidak dipakai).
 */
export async function refreshEstimate(tx: Q, eventId: string): Promise<void> {
  const lock = await tx.query(`SELECT 1 FROM waiting_rooms WHERE event_id = $1 FOR UPDATE SKIP LOCKED`, [eventId]);
  if (!lock.rows.length) return;
  const big = (
    await tx.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NULL LIMIT ${EXACT_POSITION_MAX + 1}) x`, [eventId])
  ).rows[0].n as number;
  if (big <= EXACT_POSITION_MAX) {
    await tx.query(`UPDATE waiting_rooms SET queue_total = NULL, queue_bounds = NULL, estimated_at = NULL WHERE event_id = $1 AND queue_total IS NOT NULL`, [eventId]);
    return;
  }
  const fr = Array.from({ length: 100 }, (_, i) => (i + 1) / 100);
  // Kuantil atas seluruh antrean mahal untuk antrean ratusan ribu → paling sering tiap 15 dtk per event.
  await tx.query(
    `UPDATE waiting_rooms w SET queue_total = s.n, queue_bounds = s.bounds, estimated_at = now()
     FROM (SELECT count(*)::int AS n, percentile_disc($2::float8[]) WITHIN GROUP (ORDER BY rank) AS bounds
           FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NULL) s
     WHERE w.event_id = $1 AND (w.estimated_at IS NULL OR w.estimated_at < now() - interval '15 seconds')`,
    [eventId, fr],
  );
}

export interface QueueState {
  status: QueueStatus;
  position: number | null;
  retry_after_s: number;
  admitted_until: string | null;
}

export async function queueStatus(q: Q, eventId: string, userId: string): Promise<QueueState | null> {
  const s = roomSettings();
  const info = await loadRoom(q, eventId, userId);
  if (!info || info.status !== 'PUBLISHED') return null; // sama dengan GET event publik: bukan PUBLISHED → 404
  const mk = (status: QueueStatus, retry: number, position: number | null = null, until: Date | null = null): QueueState => ({
    status,
    position,
    retry_after_s: retry,
    admitted_until: until ? new Date(until).toISOString() : null,
  });
  if (info.started || !waitingRoomActive(info.mode, info.total_quota, s)) return mk('inactive', 30);
  if (info.entry_valid) return mk('admitted', 10, null, info.entry_expires_at);
  if (info.remaining <= 0) return mk('sold_out', 15);
  if (info.entry_admitted_at) return mk('expired', 10);
  if (info.entry_rank === null) return mk('not_joined', 10);
  const ahead = (
    await q.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NULL AND (rank, user_id) < ($2::float8, $3::uuid) LIMIT ${EXACT_POSITION_MAX}) x`,
      [eventId, info.entry_rank, userId],
    )
  ).rows[0].n as number;
  const position = ahead < EXACT_POSITION_MAX ? ahead + 1 : await estimatePosition(q, eventId, info.entry_rank, ahead);
  const etaS = position / (s.perMinute / 60);
  return mk('waiting', clamp(Math.round(etaS / 6), position > FAR_POSITION ? FAR_RETRY_MIN_S : 5, 30), position);
}

/** Gabung antrean (idempoten). Akun yang giliran lamanya kedaluwarsa masuk lagi di belakang; selain itu tidak mengubah apa pun. */
export async function joinQueue(q: Q, eventId: string, userId: string): Promise<QueueState | null> {
  const info = await loadRoom(q, eventId, userId);
  if (!info || info.status !== 'PUBLISHED') return null;
  if (info.started) throw unprocessable('Penjualan tiket untuk event ini sudah ditutup'); // konsisten dengan validasi order
  if (waitingRoomActive(info.mode, info.total_quota) && info.remaining > 0 && !info.entry_valid) {
    // Sebelum penjualan dibuka: rank acak di [-1,0) (urutan diacak, bergabung lebih awal tak menguntungkan). Sesudahnya: waktu (FIFO).
    await q.query(`INSERT INTO waiting_rooms (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING`, [eventId]);
    // Antrean kosong → jam laju direset: "waktu terlewat" selama kosong tidak boleh menjadi semburan izin saat peserta pertama masuk.
    await q.query(
      `UPDATE waiting_rooms SET updated_at = now() WHERE event_id = $1 AND NOT EXISTS (SELECT 1 FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NULL)`,
      [eventId],
    );
    await q.query(
      `INSERT INTO waiting_room_entries (event_id, user_id, rank) VALUES ($1, $2, CASE WHEN $3::boolean THEN extract(epoch FROM clock_timestamp()) ELSE random() - 1 END)
       ON CONFLICT (event_id, user_id) DO UPDATE
         SET rank = EXCLUDED.rank, joined_at = now(), admitted_at = NULL, expires_at = NULL
         WHERE waiting_room_entries.expires_at IS NOT NULL AND waiting_room_entries.expires_at <= now()`,
      [eventId, userId, info.sale_open],
    );
  }
  return queueStatus(q, eventId, userId);
}

/**
 * Satu putaran izin masuk untuk satu event (dipanggil job; diekspor untuk tes). Per event satu transaksi dengan
 * `FOR UPDATE SKIP LOCKED` pada barisnya → replika/putaran bersamaan tidak membagi dua. Laju = perMinute × waktu terlewat
 * (maks. ADMIT_ELAPSED_CAP_S), sisa pecahan dibawa ke putaran berikutnya lewat `updated_at`, jadi tidak ada drift.
 * Jumlah dibatasi juga oleh sisa kuota dikurangi izin aktif yang belum membeli (tidak mengizinkan lebih banyak dari yang bisa dibeli).
 */
export async function admitEvent(tx: Q, eventId: string): Promise<number> {
  const room = (await tx.query(`SELECT extract(epoch FROM now() - updated_at)::float8 AS elapsed FROM waiting_rooms WHERE event_id = $1 FOR UPDATE SKIP LOCKED`, [eventId])).rows[0];
  if (!room) return 0;
  const reset = () => tx.query(`UPDATE waiting_rooms SET updated_at = now() WHERE event_id = $1`, [eventId]);
  const s = roomSettings();
  const info = await loadRoom(tx, eventId, null);
  // Tidak aktif / belum dibuka / sudah mulai / habis: tidak ada izin; jam di-reset agar tidak menumpuk "utang" yang meledak saat dibuka.
  if (!info || info.status !== 'PUBLISHED' || !waitingRoomActive(info.mode, info.total_quota, s) || info.started || !info.sale_open || info.remaining <= 0) {
    await reset();
    return 0;
  }
  const elapsed = Math.min(Math.max(Number(room.elapsed), 0), ADMIT_ELAPSED_CAP_S);
  let k = Math.floor((s.perMinute * elapsed) / 60);
  if (k < 1) return 0; // belum cukup waktu: jam tidak disentuh, pecahan menumpuk
  // Izin aktif yang belum menghasilkan order (RESERVED/PAID sesudah izin) masih "memegang" kuota.
  const held = (
    await tx.query(
      `SELECT count(*)::int AS n FROM waiting_room_entries w
       WHERE w.event_id = $1 AND w.admitted_at IS NOT NULL AND w.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.event_id = w.event_id AND o.user_id = w.user_id AND o.created_at >= w.admitted_at AND o.status IN ('RESERVED','PAID'))`,
      [eventId],
    )
  ).rows[0].n as number;
  k = Math.min(k, Math.max(0, info.remaining - held));
  if (k < 1) return 0; // kuota sudah terpegang izin aktif; jam dibiarkan (dibatasi ADMIT_ELAPSED_CAP_S)
  const r = await tx.query(
    `WITH pick AS (
       SELECT user_id FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NULL ORDER BY rank, user_id LIMIT $2 FOR UPDATE SKIP LOCKED
     ), up AS (
       UPDATE waiting_room_entries w SET admitted_at = now(), expires_at = now() + make_interval(mins => $3)
       FROM pick WHERE w.event_id = $1 AND w.user_id = pick.user_id AND w.admitted_at IS NULL
       RETURNING w.rank
     )
     UPDATE waiting_rooms SET admitted_through = coalesce((SELECT max(rank) FROM up), admitted_through),
       updated_at = now() - make_interval(secs => $4)
     WHERE event_id = $1 RETURNING (SELECT count(*) FROM up)::int AS n`,
    [eventId, k, s.admissionMinutes, Math.max(0, elapsed - (k * 60) / s.perMinute)],
  );
  return r.rows[0]?.n ?? 0;
}

export const admitJob: Job = {
  name: 'waiting-room-admit',
  everyMs: ADMIT_TICK_MS,
  async run({ db, log }) {
    if (!settings.bool('ticketing.waiting_room_enabled')) return;
    // Ruang yang paling lama tidak dilayani lebih dulu (adil bila > 200 ruang antre bersamaan).
    const rooms = await db.query(
      `SELECT w.event_id FROM waiting_rooms w
        WHERE EXISTS (SELECT 1 FROM waiting_room_entries x WHERE x.event_id = w.event_id AND x.admitted_at IS NULL)
        ORDER BY w.updated_at LIMIT 200`,
    );
    for (const r of rooms) {
      // Satu event bermasalah tidak boleh menghentikan admit event lain di tick yang sama.
      try {
        const n = await db.tx(async (tx) => {
          const x = await admitEvent(tx as unknown as Q, r.event_id);
          await refreshEstimate(tx as unknown as Q, r.event_id);
          return x;
        });
        if (n) log.info({ eventId: r.event_id, admitted: n }, 'ruang tunggu: pembeli diizinkan masuk');
      } catch (err) {
        log.warn({ eventId: r.event_id, err }, 'ruang tunggu: admit event gagal, lanjut ke event berikutnya');
      }
    }
  },
};

/** Retensi: entri kedaluwarsa > 1 hari, serta entri & baris ruang milik event usai/dibatalkan > 1 hari. Berbatch & idempoten. */
export async function purgeWaitingRoom(q: Q, batch = 5000): Promise<{ entries: number; rooms: number }> {
  const ended = `(e.ends_at < now() - interval '${RETENTION}' OR (e.status = 'CANCELLED' AND coalesce(e.cancelled_at, e.starts_at) < now() - interval '${RETENTION}'))`;
  const e = await q.query(
    `WITH del AS (
       SELECT w.ctid FROM waiting_room_entries w
       WHERE w.expires_at < now() - interval '${RETENTION}'
          OR EXISTS (SELECT 1 FROM events e WHERE e.id = w.event_id AND ${ended})
       LIMIT $1
     ) DELETE FROM waiting_room_entries w USING del WHERE w.ctid = del.ctid`,
    [batch],
  );
  const r = await q.query(
    `DELETE FROM waiting_rooms w WHERE EXISTS (SELECT 1 FROM events e WHERE e.id = w.event_id AND ${ended})
       AND NOT EXISTS (SELECT 1 FROM waiting_room_entries x WHERE x.event_id = w.event_id)`,
  );
  return { entries: e.rowCount ?? 0, rooms: r.rowCount ?? 0 };
}

export const purgeJob: Job = {
  name: 'waiting-room-purge',
  everyMs: 3_600_000,
  async run({ db, log }) {
    // Ulangi per batch sampai habis (maks 20 batch/jam) agar backlog besar tidak butuh berhari-hari.
    const total = { entries: 0, rooms: 0 };
    for (let i = 0; i < 20; i++) {
      const r = await purgeWaitingRoom(db.pool as unknown as Q);
      total.entries += r.entries;
      total.rooms += r.rooms;
      if (r.entries < 5000) break;
    }
    if (total.entries || total.rooms) log.info(total, 'ruang tunggu: entri lama dibersihkan');
  },
};

/** Rute antrean & admin; dipanggil dari scope `requireAuth` di routes.ts. */
export function waitingRoomRoutes(a: FastifyInstance, { db }: ServiceContext) {
  const pool = db.pool as unknown as Q;

  a.post('/v1/ticketing/events/:id/queue', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Event');
    await assertNotSuspended(db, req.user!.sub); // sama seperti order (#16)
    const st = await joinQueue(pool, id.toLowerCase(), req.user!.sub);
    if (!st) throw notFound('Event');
    return st;
  });

  a.get('/v1/ticketing/events/:id/queue', async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Event');
    const st = await queueStatus(pool, id.toLowerCase(), req.user!.sub);
    if (!st) throw notFound('Event');
    return st;
  });

  // Daftar event untuk back office: kuota, ruang tunggu, dan jumlah yang menunggu. Urut starts_at terdekat; bawaan hanya PUBLISHED yang belum lewat.
  a.get('/v1/admin/ticketing/events', { preHandler: requirePermission('ticketing.manage') }, async (req) => {
    const q = z
      .object({ q: z.string().trim().max(100).optional(), scope: z.enum(['upcoming', 'all']).default('upcoming'), limit: z.string().optional(), cursor: z.string().optional() })
      .parse(req.query);
    const { limit, offset } = pageParams(q);
    // % _ \ pada pencarian dianggap literal (bukan wildcard LIKE).
    const needle = q.q ? q.q.replace(/[\\%_]/g, '\\$&') : null;
    const rows = await db.query(
      `SELECT e.id, e.slug, e.title, e.org_id, e.starts_at, e.status, e.waiting_room,
              coalesce(t.quota, 0)::bigint AS total_quota, coalesce(t.sold, 0)::bigint AS sold, coalesce(t.reserved, 0)::bigint AS reserved,
              (SELECT count(*) FROM waiting_room_entries w WHERE w.event_id = e.id AND w.admitted_at IS NULL)::int AS queue_waiting
       FROM events e
       LEFT JOIN LATERAL (SELECT sum(quota) AS quota, sum(sold) AS sold, sum(reserved) AS reserved FROM ticket_types WHERE event_id = e.id) t ON true
       WHERE ($1::text = 'all' OR (e.status = 'PUBLISHED' AND e.ends_at >= now()))
         AND ($2::text IS NULL OR e.title ILIKE '%' || $2 || '%' ESCAPE '\\')
       ORDER BY e.starts_at, e.id LIMIT $3 OFFSET $4`,
      [q.scope, needle, limit, offset],
    );
    const s = roomSettings();
    return {
      data: rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        title: r.title,
        org_id: r.org_id,
        starts_at: r.starts_at,
        status: r.status,
        total_quota: Number(r.total_quota),
        sold: Number(r.sold),
        reserved: Number(r.reserved),
        waiting_room: r.waiting_room as WaitingRoomMode,
        waiting_room_active: r.status === 'PUBLISHED' && waitingRoomActive(r.waiting_room, Number(r.total_quota), s),
        queue_waiting: r.queue_waiting,
      })),
      next_cursor: nextCursor(offset, limit, rows.length),
    };
  });

  a.patch('/v1/admin/ticketing/events/:id/waiting-room', { preHandler: requirePermission('ticketing.manage') }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Event');
    const b = z.object({ mode: z.enum(['auto', 'on', 'off']), note: z.string().trim().max(500).optional() }).parse(req.body);
    return db.tx(async (tx) => {
      const e = (await tx.query(`SELECT id, waiting_room FROM events WHERE id = $1 FOR UPDATE`, [id.toLowerCase()])).rows[0];
      if (!e) throw notFound('Event');
      if (e.waiting_room !== b.mode) {
        await tx.query(`UPDATE events SET waiting_room = $2 WHERE id = $1`, [e.id, b.mode]);
        await audit(tx, { actorId: req.user!.sub, action: 'event.waiting_room.set', entity: 'event', entityId: e.id, data: { from: e.waiting_room, to: b.mode, note: b.note ?? null } });
      }
      const q = (await tx.query(`SELECT coalesce(sum(quota), 0)::bigint AS n FROM ticket_types WHERE event_id = $1`, [e.id])).rows[0];
      return { waiting_room: b.mode, waiting_room_active: waitingRoomActive(b.mode, Number(q.n)) };
    });
  });
}

/** Galat 409 gerbang order. */
export function waitingRoomError(req: { headers: Record<string, unknown> }, eventId: string) {
  return conflict(WAITING_ROOM_MESSAGE[reqLocale(req)], { code: 'WAITING_ROOM', queue_url: `/v1/ticketing/events/${eventId}/queue` });
}
