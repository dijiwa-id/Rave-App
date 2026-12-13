// #26 tahap 2: kode QR berputar versi browser (WebCrypto) HARUS identik dengan server (node:crypto) — bila tidak,
// perangkat gate offline akan menolak tiket sah. Juga menguji validasi offline murni.
import { describe, expect, it } from 'vitest';
import { rotatingCode as serverCode, ticketGateKey } from '@rave/domain';
import { parseTicketPayload, rotatingCode, verifyRotatingCode } from './ticket-code';
import { admit, indexPack, validateOffline, type CheckinPack } from './checkin-offline';

const SECRET = 'a3f1c2d4e5f60718293a4b5c6d7e8f9011223344';
const KEY = ticketGateKey(SECRET);
const TID = '0190d000-0000-7000-8000-0000000000a1';

describe('kode berputar web = server', () => {
  it('identik di banyak titik waktu', async () => {
    for (const at of [0, 1_700_000_000_000, 1_800_000_123_456, Date.now()]) expect(await rotatingCode(KEY, at)).toBe(serverCode(KEY, at));
  });
  it('kunci gerbang ≠ secret: kode dari secret mentah tidak lolos verifikasi kunci gerbang', async () => {
    const at = 1_800_000_000_000;
    expect(await verifyRotatingCode(KEY, serverCode(SECRET, at), at)).toBe(false);
  });
  it('toleransi ±1 langkah, ditolak di langkah ke-3', async () => {
    const at = 1_800_000_000_000;
    const code = serverCode(KEY, at);
    expect(await verifyRotatingCode(KEY, code, at + 15_000)).toBe(true);
    expect(await verifyRotatingCode(KEY, code, at + 45_000)).toBe(false);
  });
  it('parse payload', () => {
    expect(parseTicketPayload(` RAVE1.${TID.toUpperCase()}.123456 `)).toEqual({ ticketId: TID, code: '123456' });
    expect(parseTicketPayload('RAVE1.bukan.123456')).toBeNull();
  });
});

describe('validasi offline', () => {
  const now = Date.now();
  const pack = (over: Partial<CheckinPack> = {}): CheckinPack => ({
    v: 1, event_id: 'e1', generated_at: new Date(now).toISOString(), valid_until: new Date(now + 3600_000).toISOString(), step_seconds: 15,
    tickets: [
      { id: TID, k: KEY, holder_name: 'Sari', type_name: 'Reguler', status: 'VALID', checked_in_at: null, gate: null },
      { id: '0190d000-0000-7000-8000-0000000000a2', k: KEY, holder_name: 'Budi', type_name: 'VIP', status: 'CHECKED_IN', checked_in_at: '2026-12-13T12:00:00Z', gate: 'Gate B' },
    ],
    ...over,
  });
  const payload = (id = TID) => `RAVE1.${id}.${serverCode(KEY, now)}`;

  it('tiket sah lolos; scan ulang di perangkat yang sama → DUPLICATE', async () => {
    const idx = indexPack(pack());
    const r = await validateOffline(idx, payload(), now);
    expect(r.ok).toBe(true);
    admit(idx, payload(), new Date(now).toISOString(), 'Gate A');
    expect(await validateOffline(idx, payload(), now)).toMatchObject({ ok: false, reason: 'DUPLICATE', ticket: { gate: 'Gate A' } });
  });
  it('sudah masuk sebelum paket diunduh → DUPLICATE dengan gate asal', async () => {
    const r = await validateOffline(indexPack(pack()), payload('0190d000-0000-7000-8000-0000000000a2'), now);
    expect(r).toMatchObject({ ok: false, reason: 'DUPLICATE', ticket: { gate: 'Gate B' } });
  });
  it('kode kedaluwarsa, tiket asing, format salah, paket kedaluwarsa', async () => {
    const idx = indexPack(pack());
    expect((await validateOffline(idx, `RAVE1.${TID}.${serverCode(KEY, now - 120_000)}`, now)).reason).toBe('EXPIRED_CODE');
    expect((await validateOffline(idx, payload('0190d000-0000-7000-8000-0000000000ff'), now)).reason).toBe('WRONG_EVENT');
    expect((await validateOffline(idx, 'sembarang', now)).reason).toBe('INVALID');
    expect((await validateOffline(indexPack(pack({ valid_until: new Date(now - 1).toISOString() })), payload(), now)).reason).toBe('PACK_EXPIRED');
  });
  it('antrean tersimpan memulihkan daftar yang sudah diloloskan', async () => {
    const idx = indexPack(pack(), [{ client_id: 'c1', event_id: 'e1', payload: payload(), gate: 'Gate C', scanned_at: new Date(now).toISOString(), local_ok: true }]);
    expect((await validateOffline(idx, payload(), now)).reason).toBe('DUPLICATE');
  });
});
