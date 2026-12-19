import { assertTransition, calendarStatusFor, InvalidTransitionError, computeCancellation, type BookingActor, type BookingStatus } from '@rave/domain';
import { conflict, notFound, publish, settings, uuidv7, type Client } from '@rave/service-kit';
import type { BookingRow } from './common.js';

const TERMINAL_FREE: BookingStatus[] = ['DECLINED', 'WITHDRAWN', 'EXPIRED', 'CANCELLED_BY_PROMOTOR', 'CANCELLED_BY_ARTIST', 'FORCE_MAJEURE'];

export async function loadBooking(c: Client, id: string, lock = false): Promise<BookingRow> {
  const r = await c.query(`SELECT * FROM bookings WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rows[0]) throw notFound('Booking');
  return r.rows[0];
}

/** Lepas slot kalender booking; bila slot itu HOLD_1, naikkan HOLD_2 pada tanggal yang sama (REQ-B2B-02). */
export async function releaseSlot(c: Client, bookingId: string) {
  const r = await c.query(`DELETE FROM calendar_slots WHERE booking_id=$1 RETURNING artist_id, period, status`, [bookingId]);
  const s = r.rows[0];
  if (s?.status === 'HOLD_1') {
    await c.query(
      `UPDATE calendar_slots SET status='HOLD_1' WHERE id = (
         SELECT id FROM calendar_slots WHERE artist_id=$1 AND status='HOLD_2' AND period && $2::daterange ORDER BY created_at LIMIT 1)`,
      [s.artist_id, s.period],
    );
  }
}

/** Sinkron status kalender mengikuti status booking (§7.1). Konflik → 23P01 (exclusion) → 409. */
export async function syncCalendar(c: Client, b: BookingRow, to: BookingStatus) {
  if (TERMINAL_FREE.includes(to)) return releaseSlot(c, b.id);
  const cal = calendarStatusFor(to);
  if (!cal) return;
  await c.query(
    `INSERT INTO calendar_slots (id, artist_id, period, status, booking_id, note)
     VALUES ($1,$2, daterange($3::date, $3::date, '[]'), $4, $5, $6)
     ON CONFLICT (booking_id) DO UPDATE SET status = EXCLUDED.status`,
    [uuidv7(), b.artist_id, b.event_date, cal, b.id, b.event_name],
  );
}

/**
 * Satu-satunya jalan mengubah status booking: validasi state machine, update, timeline,
 * sinkron kalender, event outbox — semuanya dalam transaksi pemanggil.
 */
/** Validasi transisi; yang tak sah → 409 (bukan 500). Dipakai juga sebelum gerbang S&K agar status final dijawab 409 lebih dulu. */
export function assertCanTransition(b: Pick<BookingRow, 'status'>, to: BookingStatus, actor: BookingActor): void {
  try {
    assertTransition(b.status as BookingStatus, to, actor);
  } catch (e) {
    if (e instanceof InvalidTransitionError) throw conflict(`Booking sudah berstatus ${b.status}; aksi ini tidak berlaku lagi`, { code: 'INVALID_TRANSITION', from: b.status, to });
    throw e;
  }
}

export async function transition(
  c: Client,
  b: BookingRow,
  to: BookingStatus,
  actor: BookingActor,
  opts: { actorId?: string | null; note?: string | null; set?: Record<string, unknown> } = {},
): Promise<BookingRow> {
  // Aksi ganda/paralel (mis. dua pembatalan bersamaan): yang kalah balapan melihat status baru → 409, bukan 500.
  assertCanTransition(b, to, actor);
  const set = { ...(opts.set ?? {}) };
  const cols = Object.keys(set);
  const r = await c.query(
    `UPDATE bookings SET status=$2, updated_at=now() ${cols.map((k, i) => `, ${k}=$${i + 3}`).join('')} WHERE id=$1 RETURNING *`,
    [b.id, to, ...cols.map((k) => set[k])],
  );
  const nb: BookingRow = r.rows[0];
  await c.query(`INSERT INTO booking_events (booking_id, from_status, to_status, actor, actor_id, note) VALUES ($1,$2,$3,$4,$5,$6)`, [
    b.id,
    b.status,
    to,
    actor,
    opts.actorId ?? null,
    opts.note ?? null,
  ]);
  await syncCalendar(c, nb, to);
  await publish(c, 'booking.status.changed', b.id, {
    bookingId: b.id,
    artistId: b.artist_id,
    promotorOrgId: b.promotor_org_id,
    from: b.status,
    to,
    fee: nb.agreed_fee ?? nb.latest_fee ?? nb.budget,
    eventDate: b.event_date,
  });
  return nb;
}

/** Split fee untuk pencairan; default 100% ke org artis (REQ-B2B-13). */
export async function feeSplits(c: Client, b: BookingRow): Promise<{ partyId: string; pct: number }[]> {
  const r = await c.query(`SELECT party_id, pct FROM fee_splits WHERE artist_id=$1 ORDER BY position`, [b.artist_id]);
  const fallback = b.artist_org_id ?? b.artist_id;
  if (!r.rows.length) return [{ partyId: fallback, pct: 100 }];
  return r.rows.map((x) => ({ partyId: x.party_id ?? fallback, pct: Number(x.pct) }));
}

export interface ReleaseTerms {
  splits: { partyId: string; pct: number }[];
  /** Tarif PPh dari kontrak (%). */
  taxPct: number;
  /** Komisi platform dari kontrak (%). */
  commissionPct?: number;
  payeeType: 'individual' | 'company';
}

/**
 * Syarat pencairan booking (audit go-live B4): yang dibekukan saat kontrak aktif (`contracts.release_terms`);
 * kontrak lama tanpa snapshot → tarif & komisi dari data kontrak, split dari `fee_splits` (perilaku lama).
 */
export async function releaseTerms(c: Client, b: BookingRow): Promise<ReleaseTerms> {
  const k = (await c.query(`SELECT release_terms, terms, data_snapshot FROM contracts WHERE booking_id=$1`, [b.id])).rows[0];
  const rt = k?.release_terms;
  if (rt?.splits?.length) return { splits: rt.splits, taxPct: Number(rt.tax_pct), commissionPct: rt.commission_pct ?? undefined, payeeType: rt.tax_kind === 'PPH21' ? 'individual' : 'company' };
  const tax = k?.data_snapshot?.money?.tax;
  return {
    splits: await feeSplits(c, b),
    taxPct: tax?.pct != null ? Number(tax.pct) : settings.num('contract.pph23_pct'),
    commissionPct: k?.terms?.fee_split?.platform_pct ?? undefined,
    payeeType: tax?.payee === 'individual' ? 'individual' : 'company',
  };
}

/** Bekukan syarat pencairan saat kontrak menjadi aktif (dipanggil sekali; tidak menimpa yang sudah ada). */
export async function freezeReleaseTerms(c: Client, b: BookingRow, contractId: string) {
  const k = (await c.query(`SELECT terms, data_snapshot FROM contracts WHERE id=$1`, [contractId])).rows[0];
  const tax = k?.data_snapshot?.money?.tax;
  const terms = {
    splits: await feeSplits(c, b),
    tax_pct: tax?.pct != null ? Number(tax.pct) : settings.num('contract.pph23_pct'),
    tax_kind: tax?.kind ?? 'PPH23',
    commission_pct: k?.terms?.fee_split?.platform_pct ?? null,
  };
  await c.query(`UPDATE contracts SET release_terms = $2 WHERE id=$1 AND release_terms IS NULL`, [contractId, JSON.stringify(terms)]);
}

export async function managementOrgId(c: Client, b: BookingRow): Promise<string | null> {
  const r = await c.query(
    `SELECT f.party_id FROM fee_splits f JOIN orgs o ON o.id = f.party_id WHERE f.artist_id=$1 AND o.type='MANAGEMENT' LIMIT 1`,
    [b.artist_id],
  );
  return r.rows[0]?.party_id ?? null;
}

/**
 * Batalkan atas nama promotor karena pembayaran tidak masuk (sistem). Dana yang SUDAH masuk (bila ada) hangus ke artis
 * sesuai kontrak (§7.2), dipotong komisi & PPh; tanpa dana masuk (DP tak dibayar) tidak ada yang hangus. Selalu mem-publish
 * `booking.cancelled` agar finance menutup escrow (AWAITING_DP → REFUNDED) dan menandai invoice yang tersisa kedaluwarsa.
 * Dipakai oleh: AT_RISK sampai hari-H, konsumen `finance.payment.failed` (DP kedaluwarsa), dan job pengaman DP.
 */
export async function cancelUnpaid(c: Client, b: BookingRow, note: string, reason: string): Promise<void> {
  const out = computeCancellation({ party: 'promotor', daysBeforeEvent: 0, dpPaid: b.dp_paid, settlementPaid: b.settlement_paid, fee: b.agreed_fee ?? 0 });
  await transition(c, b, 'CANCELLED_BY_PROMOTOR', 'system', { note, set: { cancellation: JSON.stringify({ ...out, days_before_event: 0, reason }) } });
  const rt = await releaseTerms(c, b);
  await publish(c, 'booking.cancelled', b.id, {
    bookingId: b.id, party: 'promotor', daysBeforeEvent: 0, toArtist: out.toArtist, refundToPromotor: out.refundToPromotor, artistPenalty: 0, holdForReschedule: false,
    artistId: b.artist_id, artistOrgId: b.artist_org_id, promotorOrgId: b.promotor_org_id, taxPct: rt.taxPct, commissionPct: rt.commissionPct, splits: rt.splits,
  });
}
