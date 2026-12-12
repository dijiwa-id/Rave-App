import { audit, publish, settings, type Job } from '@rave/service-kit';
import { AUTO_COMPLETE_MS, FAST_CLOCK, todayWib, type BookingRow } from './common.js';
import { completeBooking, } from './routes-bookings.js';
import { cancelUnpaid, loadBooking, transition } from './repo.js';

/** Toleransi di atas tenggat DP agar pembayaran yang sedang diproses (webhook/ledger) tidak keburu dibatalkan. */
export const DP_GRACE_SECONDS = 3600;

/**
 * Timer saga booking (§7.1, §10.6). Di produksi dijalankan Temporal workflow per booking;
 * di sini job periodik yang idempoten (FOR UPDATE SKIP LOCKED) agar aman untuk banyak replika.
 */
export const bookingTimers: Job = {
  name: 'booking-timers',
  everyMs: FAST_CLOCK ? 5_000 : 30_000,
  async run({ db, log }) {
    const step = async (sql: string, params: unknown[], fn: (c: any, b: BookingRow) => Promise<unknown>) => {
      const ids = (await db.query(sql, params)).map((r) => r.id);
      for (const id of ids) {
        await db
          .tx(async (c) => {
            const b = await loadBooking(c, id, true);
            await fn(c, b);
          })
          .catch((e) => log.warn({ err: e?.message, id }, 'timer booking gagal'));
      }
    };
    const today = todayWib();
    // Hold kedaluwarsa (default 72 jam) → EXPIRED; HOLD_2 naik ke HOLD_1 (releaseSlot).
    await step(`SELECT id FROM bookings WHERE status IN ('INQUIRY','NEGOTIATING') AND hold_expires_at < now()`, [], (c, b) =>
      ['INQUIRY', 'NEGOTIATING'].includes(b.status) ? transition(c, b, 'EXPIRED', 'system', { note: 'Hold kedaluwarsa' }) : Promise.resolve(),
    );
    // Inquiry/negosiasi TANPA hold yang tidak bergerak → EXPIRED (sebelumnya menggantung selamanya — audit go-live).
    await step(
      `SELECT id FROM bookings WHERE status IN ('INQUIRY','NEGOTIATING') AND hold_expires_at IS NULL AND updated_at < now() - make_interval(days => $1)`,
      [settings.num('booking.inquiry_ttl_days')],
      (c, b) => (['INQUIRY', 'NEGOTIATING'].includes(b.status) ? transition(c, b, 'EXPIRED', 'system', { note: 'Tidak ada respons dalam batas waktu inquiry' }) : Promise.resolve()),
    );
    // Kontrak tidak ditandatangani sampai batas waktu (contract.sign_window_days → contracts.expires_at) → EXPIRED.
    await step(
      `SELECT b.id FROM bookings b JOIN contracts k ON k.booking_id = b.id WHERE b.status='CONTRACT_SENT' AND k.expires_at < now() AND k.status NOT IN ('ACTIVE','SIGNED')`,
      [],
      async (c, b) => {
        if (b.status !== 'CONTRACT_SENT') return;
        await c.query(`UPDATE contracts SET status = CASE WHEN status='SENT' THEN 'VOID' ELSE 'CANCELLED' END WHERE booking_id=$1 AND status NOT IN ('ACTIVE','SIGNED','VOID','CANCELLED')`, [b.id]);
        await transition(c, b, 'EXPIRED', 'system', { note: 'Kontrak tidak ditandatangani semua pihak sampai batas waktu' });
      },
    );
    // Jalur utama DP tak dibayar: invoice-expiry di finance → finance.payment.failed → konsumen booking (consumers.ts), memakai cancelUnpaid.
    // Job ini PENGAMAN bila jalur itu tidak berjalan (invoice DP tak ada / event macet): batal setelah booking.dp_due_hours + toleransi.
    await step(
      `SELECT b.id FROM bookings b WHERE b.status='SIGNED' AND b.dp_paid = 0
          AND (SELECT max(e.created_at) FROM booking_events e WHERE e.booking_id=b.id AND e.to_status='SIGNED') < now() - make_interval(secs => $1)`,
      [settings.num('booking.dp_due_hours') * 3600 + DP_GRACE_SECONDS],
      async (c, b) => {
        if (b.status !== 'SIGNED' || Number(b.dp_paid) > 0) return;
        await cancelUnpaid(c, b, 'DP tidak dibayar sampai tenggat — booking dibatalkan, tanggal dibebaskan', 'DP tidak dibayar');
      },
    );
    // AT_RISK sampai hari-H tanpa pelunasan → dibatalkan atas nama promotor; DP hangus ke artis.
    await step(`SELECT id FROM bookings WHERE status='AT_RISK' AND event_date <= $1::date`, [today], async (c, b) => {
      if (b.status !== 'AT_RISK') return;
      await cancelUnpaid(c, b, 'Pelunasan tidak masuk sampai hari-H — DP hangus ke artis', 'Pelunasan tidak dibayar');
    });
    // Pelunasan belum masuk pada H-N → AT_RISK (manajemen berhak membatalkan, DP tidak kembali).
    await step(`SELECT id FROM bookings WHERE status='BOOKED' AND event_date - settlement_days_before <= $1::date`, [today], (c, b) =>
      b.status === 'BOOKED' ? transition(c, b, 'AT_RISK', 'system', { note: 'Pelunasan terlambat' }) : Promise.resolve(),
    );
    // Hari-H.
    await step(`SELECT id FROM bookings WHERE status='BOOKED_AND_SECURED' AND event_date <= $1::date`, [today], (c, b) =>
      b.status === 'BOOKED_AND_SECURED' ? transition(c, b, 'SHOW_DAY', 'system', { set: { show_day_at: new Date().toISOString() } }) : Promise.resolve(),
    );
    // 24 jam (fast clock: 60 dtk) tanpa keberatan setelah hari-H → COMPLETED.
    await step(`SELECT id FROM bookings WHERE status='SHOW_DAY' AND coalesce(show_day_at, event_date::timestamptz) < now() - make_interval(secs => $1)`, [AUTO_COMPLETE_MS / 1000], (c, b) =>
      b.status === 'SHOW_DAY' ? completeBooking(c, b, 'system') : Promise.resolve(),
    );
  },
};

/**
 * Eskalasi sengketa tanpa putusan (issue #11, B6): sengketa OPEN yang lebih tua dari `booking.dispute_escalation_days`
 * ditandai `escalated_at` + event `booking.dispute.escalated` (notifikasi para pihak). SENGAJA tidak menyentuh status booking,
 * escrow, atau dana: dana tidak pernah dilepas sepihak — hanya putusan mediator (`/v1/admin/disputes/:id/resolve`).
 * Idempoten: UPDATE ... WHERE escalated_at IS NULL AND status='OPEN' di dalam tx + FOR UPDATE SKIP LOCKED (aman paralel/restart).
 */
export const disputeEscalation: Job = {
  name: 'dispute-escalation',
  everyMs: FAST_CLOCK ? 10_000 : 300_000,
  async run({ db, log }) {
    const days = settings.num('booking.dispute_escalation_days');
    const ids = (
      await db.query(
        `SELECT id FROM disputes WHERE status='OPEN' AND escalated_at IS NULL AND created_at < now() - make_interval(days => $1) ORDER BY created_at LIMIT 200`,
        [days],
      )
    ).map((r) => r.id);
    for (const id of ids) {
      await db
        .tx(async (c) => {
          const d = (
            await c.query(
              `SELECT d.id, d.booking_id, d.by_party, floor(extract(epoch FROM (now() - d.created_at)) / 86400)::int AS age_days,
                      b.artist_id, b.promotor_org_id, b.event_name
                 FROM disputes d JOIN bookings b ON b.id = d.booking_id
                WHERE d.id=$1 AND d.status='OPEN' AND d.escalated_at IS NULL FOR UPDATE OF d SKIP LOCKED`,
              [id],
            )
          ).rows[0];
          if (!d) return;
          const r = await c.query(`UPDATE disputes SET escalated_at = now() WHERE id=$1 AND status='OPEN' AND escalated_at IS NULL`, [id]);
          if (r.rowCount !== 1) return;
          const payload = { bookingId: d.booking_id, disputeId: d.id, ageDays: d.age_days, byParty: d.by_party, artistId: d.artist_id, promotorOrgId: d.promotor_org_id, eventName: d.event_name };
          await publish(c, 'booking.dispute.escalated', d.booking_id, payload);
          await audit(c, { actorId: null, action: 'dispute.escalate', entity: 'dispute', entityId: d.id, data: { booking_id: d.booking_id, age_days: d.age_days, threshold_days: days, funds_unchanged: true } });
        })
        .catch((e) => log.warn({ err: e?.message, id }, 'eskalasi sengketa gagal'));
    }
  },
};
