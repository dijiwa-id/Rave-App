// Check-in gate (REQ-TIX-04) — inti bersama untuk scan online dan sinkronisasi antrean offline (#26 tahap 2).
import { ticketGateKey, verifyRotatingCode } from '@rave/domain';
import { publish, type Client } from '@rave/service-kit';

export type CheckinReason = 'INVALID' | 'WRONG_EVENT' | 'DUPLICATE' | 'EXPIRED_CODE' | 'BAD_TIME';
export interface CheckinTicket {
  id: string;
  holder_name: string;
  type_name: string;
  status: string;
  checked_in_at?: string | null;
  gate?: string | null;
}
export interface CheckinResult {
  ok: boolean;
  reason?: CheckinReason;
  ticket?: CheckinTicket;
}

/** Scan offline hanya diterima bila waktu scan perangkat masuk akal: tidak di masa depan (> 2 mnt) dan ≤ 48 jam lalu. */
export const OFFLINE_MAX_AGE_MS = 48 * 3600_000;
export const OFFLINE_MAX_SKEW_MS = 2 * 60_000;

const PAYLOAD_RE = /^RAVE1\.([0-9a-f-]{36})\.(\d{6})$/i;
export function parsePayload(p: string): { ticketId: string; code: string } | null {
  const m = PAYLOAD_RE.exec(p.trim());
  return m ? { ticketId: m[1].toLowerCase(), code: m[2] } : null;
}

export interface CheckinInput {
  event: { id: string; starts_at: string | Date; ends_at: string | Date };
  payload: string;
  gate: string;
  userId: string;
  /** Online: tidak diisi (waktu server). Offline: waktu scan di perangkat. */
  scannedAt?: Date;
  /** Offline: id unik scan dari perangkat — sinkron ulang mengembalikan hasil yang sama (idempoten). */
  clientId?: string;
  deviceId?: string;
}

/**
 * Validasi + catat satu scan dalam transaksi `tx`. Online: kode diverifikasi pada waktu server. Offline: pada waktu scan
 * perangkat (dibatasi OFFLINE_MAX_AGE_MS / OFFLINE_MAX_SKEW_MS). Tiket yang sudah masuk → DUPLICATE beserta gate & waktu
 * check-in pertama (untuk offline = konflik: perangkat sudah meloloskan orangnya, petugas perlu menindaklanjuti).
 */
export async function checkinOne(tx: Client, inp: CheckinInput): Promise<CheckinResult & { replayed?: boolean }> {
  const { event: e, gate, userId, clientId } = inp;
  const offline = !!inp.scannedAt;
  if (clientId) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [e.id, clientId]);
    const prev = (await tx.query(`SELECT ok, reason, ticket_id FROM scan_attempts WHERE event_id = $1 AND client_id = $2`, [e.id, clientId])).rows[0];
    if (prev) {
      const t = prev.ticket_id ? await ticketInfo(tx, prev.ticket_id) : undefined;
      return { ok: prev.ok, ...(prev.reason ? { reason: prev.reason as CheckinReason } : {}), ...(t ? { ticket: t } : {}), replayed: true };
    }
  }
  const log = (ticketId: string | null, ok: boolean, reason?: CheckinReason) =>
    tx.query(`INSERT INTO scan_attempts (event_id, ticket_id, gate, ok, reason, scanned_by, client_id, scanned_at, device_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
      e.id,
      ticketId,
      gate,
      ok,
      reason ?? null,
      userId,
      clientId ?? null,
      inp.scannedAt ?? null,
      inp.deviceId ?? null,
    ]);
  const fail = async (reason: CheckinReason, ticketId: string | null, ticket?: CheckinTicket): Promise<CheckinResult> => {
    await log(ticketId, false, reason);
    return { ok: false, reason, ...(ticket ? { ticket } : {}) };
  };

  const atMs = inp.scannedAt?.getTime() ?? Date.now();
  if (offline) {
    const now = Date.now();
    const earliest = Math.max(now - OFFLINE_MAX_AGE_MS, new Date(e.starts_at).getTime() - 24 * 3600_000);
    if (!Number.isFinite(atMs) || atMs > now + OFFLINE_MAX_SKEW_MS || atMs < earliest) return fail('BAD_TIME', null);
  }
  const parsed = parsePayload(inp.payload);
  if (!parsed) return fail('INVALID', null);
  const t = (
    await tx.query(`SELECT tk.*, tt.name AS type_name FROM tickets tk JOIN ticket_types tt ON tt.id = tk.ticket_type_id WHERE tk.id = $1 FOR UPDATE OF tk`, [parsed.ticketId])
  ).rows[0];
  if (!t || t.status === 'REFUNDED') return fail('INVALID', t ? t.id : null);
  if (t.event_id !== e.id) return fail('WRONG_EVENT', t.id);
  const info: CheckinTicket = { id: t.id, holder_name: t.holder_name, type_name: t.type_name, status: t.status };
  if (t.status === 'CHECKED_IN') {
    const c = (await tx.query(`SELECT gate, checked_in_at FROM checkins WHERE ticket_id = $1`, [t.id])).rows[0];
    return fail('DUPLICATE', t.id, { ...info, checked_in_at: c?.checked_in_at ?? null, gate: c?.gate ?? null });
  }
  if (!verifyRotatingCode(ticketGateKey(t.secret), parsed.code, atMs)) return fail('EXPIRED_CODE', t.id, info);
  const ins = await tx.query(
    `INSERT INTO checkins (ticket_id, event_id, gate, scanned_by, checked_in_at, source, synced_at)
     VALUES ($1,$2,$3,$4, coalesce($5, now()), $6, CASE WHEN $6 = 'offline' THEN now() END) ON CONFLICT DO NOTHING RETURNING checked_in_at`,
    [t.id, e.id, gate, userId, inp.scannedAt ?? null, offline ? 'offline' : 'online'],
  );
  if (!ins.rowCount) return fail('DUPLICATE', t.id, info);
  await tx.query(`UPDATE tickets SET status = 'CHECKED_IN' WHERE id = $1`, [t.id]);
  await log(t.id, true);
  await publish(tx, 'ticketing.ticket.checked_in', t.id, { ticketId: t.id, eventId: e.id, gate });
  return { ok: true, ticket: { ...info, status: 'CHECKED_IN', checked_in_at: ins.rows[0].checked_in_at, gate } };
}

async function ticketInfo(tx: Client, id: string): Promise<CheckinTicket | undefined> {
  const r = (
    await tx.query(
      `SELECT tk.id, tk.holder_name, tt.name AS type_name, tk.status, c.checked_in_at, c.gate FROM tickets tk
       JOIN ticket_types tt ON tt.id = tk.ticket_type_id LEFT JOIN checkins c ON c.ticket_id = tk.id WHERE tk.id = $1`,
      [id],
    )
  ).rows[0];
  return r ?? undefined;
}
