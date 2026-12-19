// #115 D: S&K Escrow & Layanan Kontrak Artis–Promotor di titik transaksi booking (Postgres ASLI, RAVE_PG_TEST_URL).
// Tanpa versi → 422 ESCROW_TERMS_REQUIRED & tidak ada efek samping; dengan versi → sukses + persetujuan tercatat (audit_logs,
// append-only) di transaksi yang sama; versi setting kosong → perilaku lama, tanpa catatan.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setAuthzSourceForTests, settings, uuidv7 } from '@rave/service-kit';
import { authAs, pgTestHarness } from '@rave/service-kit/testing';
import { bookingRoutes } from './routes-bookings.js';
import { contractRoutes } from './routes-contracts.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const V = 'E1.0';
const SHA = 'ab'.repeat(32);

describe.skipIf(!PG_URL)('booking: S&K Escrow di titik transaksi (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  const ARTIST = uuidv7();
  const AORG = uuidv7();
  const PORG = uuidv7();
  const PU = uuidv7();
  const MU = uuidv7();
  const promotor = { sub: PU, email: 'p@uji.id', name: 'Promotor Uji', kyc: true, orgs: [{ id: PORG, type: 'PROMOTOR' as const, role: 'OWNER' as const }] };
  const manager = { sub: MU, email: 'm@uji.id', name: 'Manajer Uji', kyc: true, orgs: [{ id: AORG, type: 'ARTIST' as const, role: 'OWNER' as const, artistId: ARTIST, artist_id: ARTIST }] };
  const as = async (u: typeof promotor | typeof manager) => ({ ...(await authAs(u as any)), 'user-agent': 'vitest-ua' });
  const post = async (u: typeof promotor | typeof manager, url: string, payload: unknown, extra: Record<string, string> = {}) =>
    t.app.inject({ method: 'POST', url, headers: { ...(await as(u)), ...extra }, payload: payload as any });
  const accepts = async (entityId?: string) =>
    (await t.q(`SELECT * FROM audit_logs WHERE action='escrow_terms.accept' ${entityId ? 'AND entity_id=$1' : ''} ORDER BY id`, entityId ? [entityId] : [])) as any[];

  beforeAll(async () => {
    t = await pgTestHarness('esct', new URL('../migrations/', import.meta.url), async (a, c) => {
      await bookingRoutes(a, c as any);
      await contractRoutes(a, c as any);
    });
    await t.q(`INSERT INTO artists (id, org_id, name, slug) VALUES ($1,$2,'Band Uji','band-uji-esc')`, [ARTIST, AORG]);
    settings.apply({ 'legal.escrow_terms_sha256': SHA });
    setAuthzSourceForTests(async (_f, id) => ({ kyc: true, suspended: false, orgs: (id === PU ? promotor : manager).orgs as any }));
  }, 60_000);
  afterAll(async () => {
    setAuthzSourceForTests(null);
    await t?.close();
  });
  afterEach(() => settings.apply({ 'legal.escrow_terms_version': '' }));

  let seq = 0;
  async function booking(status: string, extra: Record<string, unknown> = {}) {
    const id = uuidv7();
    const cols = { agreed_fee: 10_000_000, dp_paid: 0, settlement_paid: 0, event_date: '2099-06-01', ...extra };
    await t.q(
      `INSERT INTO bookings (id, artist_id, artist_org_id, promotor_org_id, promotor_user_id, status, event_name, event_date, start_time, duration_min, city, venue, capacity,
                             category, format, budget, agreed_fee, dp_paid, settlement_paid)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'19:00',60,'Bandung','GOR',500,'KAMPUS','FULL_BAND',10000000,$9,$10,$11)`,
      [id, ARTIST, AORG, PORG, PU, status, `Pensi Uji ${++seq}`, cols.event_date, cols.agreed_fee, cols.dp_paid, cols.settlement_paid],
    );
    return id;
  }
  const status = async (id: string) => (await t.q(`SELECT status FROM bookings WHERE id=$1`, [id]))[0].status;
  const inquiry = (extra: Record<string, unknown> = {}) => ({
    artist_id: ARTIST, promotor_org_id: PORG, event_name: 'Pensi Baru', event_date: '2099-07-01', start_time: '19:00', duration_min: 60,
    city: 'Bandung', venue: 'GOR Saparua', capacity: 500, category: 'KAMPUS', format: 'FULL_BAND', budget: 10_000_000, ...extra,
  });

  it('titik 1 inquiry/booking: tanpa versi → 422 & tidak ada booking; salah versi → 422; benar → 201 + persetujuan tercatat', async () => {
    settings.apply({ 'legal.escrow_terms_version': V });
    const before = Number((await t.q(`SELECT count(*) n FROM bookings`))[0].n);
    const no = await post(promotor, '/v1/booking/inquiries', inquiry(), { 'idempotency-key': 'i-1' });
    expect(no.statusCode).toBe(422);
    expect(no.json()).toMatchObject({ code: 'ESCROW_TERMS_REQUIRED', escrow_terms_version: V });
    const bad = await post(promotor, '/v1/booking/inquiries', inquiry({ accept_escrow_terms_version: 'lama' }), { 'idempotency-key': 'i-1' });
    expect(bad.statusCode).toBe(422);
    expect(Number((await t.q(`SELECT count(*) n FROM bookings`))[0].n)).toBe(before);
    expect(await accepts()).toHaveLength(0);
    const ok = await post(promotor, '/v1/booking/inquiries', inquiry({ accept_escrow_terms_version: V }), { 'idempotency-key': 'i-1' });
    expect(ok.statusCode).toBe(201);
    const rows = await accepts(ok.json().id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: PU, entity: 'booking' });
    expect(rows[0].data).toMatchObject({ version: V, action: 'booking.create', role: 'promotor', user_agent: 'vitest-ua' });
    expect(rows[0].created_at).toBeTruthy();
  });

  it('versi setting kosong → perilaku lama: 201 tanpa catatan persetujuan', async () => {
    const ok = await post(promotor, '/v1/booking/inquiries', inquiry({ event_date: '2099-08-01' }), { 'idempotency-key': 'i-2' });
    expect(ok.statusCode).toBe(201);
    expect(await accepts(ok.json().id)).toHaveLength(0);
  });

  it('titik 1 offer: penawaran promotor digerbang; counter-offer artis tidak', async () => {
    const id = await booking('INQUIRY');
    const offer = { fee: 12_000_000, dp_pct: 50, settlement_days_before: 7 };
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/bookings/${id}/offers`, offer, { 'idempotency-key': 'o-1' });
    expect(no.statusCode).toBe(422);
    expect(no.json().code).toBe('ESCROW_TERMS_REQUIRED');
    expect(await status(id)).toBe('INQUIRY');
    expect(Number((await t.q(`SELECT count(*) n FROM offers WHERE booking_id=$1`, [id]))[0].n)).toBe(0);
    const ok = await post(promotor, `/v1/booking/bookings/${id}/offers`, { ...offer, accept_escrow_terms_version: V }, { 'idempotency-key': 'o-1' });
    expect(ok.statusCode).toBe(201);
    expect(await status(id)).toBe('NEGOTIATING');
    expect((await accepts(id)).map((r) => r.data.action)).toEqual(['offer.send']);
    // Objek yang disetujui + org/peran sebenarnya + hash naskah ada di bukti.
    const ev = (await accepts(id))[0].data;
    expect(ev).toMatchObject({ fee: 12_000_000, dp_pct: 50, settlement_days_before: 7, promotor_org_id: PORG, artist_org_id: AORG, actor_org_id: PORG, actor_org_role: 'OWNER', text_sha256: SHA });
    expect(ev.offer_id).toBe((await t.q(`SELECT id FROM offers WHERE booking_id=$1 AND by_party='promotor'`, [id]))[0].id);
    const counter = await post(manager, `/v1/booking/bookings/${id}/offers`, { ...offer, fee: 11_000_000 }, { 'idempotency-key': 'o-2' });
    expect(counter.statusCode).toBe(201);
    expect(await accepts(id)).toHaveLength(1);
  });

  it('titik 1 accept: promotor menyetujui counter-offer wajib versi; ditolak → status & kontrak tidak berubah', async () => {
    const id = await booking('NEGOTIATING');
    const off = uuidv7();
    await t.q(`INSERT INTO offers (id, booking_id, by_party, author_id, fee, dp_pct, settlement_days_before) VALUES ($1,$2,'management',$3,11000000,50,7)`, [off, id, MU]);
    await t.q(`UPDATE bookings SET latest_offer_id=$2, latest_fee=11000000 WHERE id=$1`, [id, off]);
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/bookings/${id}/accept`, {});
    expect(no.statusCode).toBe(422);
    expect(await status(id)).toBe('NEGOTIATING');
    expect(Number((await t.q(`SELECT count(*) n FROM contracts WHERE booking_id=$1`, [id]))[0].n)).toBe(0);
    expect(await accepts(id)).toHaveLength(0);
  });

  async function contractFor(id: string, kstatus = 'SENT') {
    const kid = uuidv7();
    await t.q(`INSERT INTO contracts (id, booking_id, template_version, body_markdown, sha256, status, draft_key, draft_sha256) VALUES ($1,$2,'v1','isi','abc',$3,'k','abc')`, [kid, id, kstatus]);
    return kid;
  }

  it('titik 2 tanda tangan (jalur /sign): tanpa versi → 422 tanpa tanda tangan; dengan versi → tercatat bersama tanda tangan', async () => {
    const id = await booking('CONTRACT_SENT');
    const kid = await contractFor(id);
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/bookings/${id}/sign`, { signer_name: 'Promotor Uji' }, { 'idempotency-key': 's-1' });
    expect(no.statusCode).toBe(422);
    expect(no.json().code).toBe('ESCROW_TERMS_REQUIRED');
    expect(Number((await t.q(`SELECT count(*) n FROM signatures WHERE contract_id=$1`, [kid]))[0].n)).toBe(0);
    const ok = await post(promotor, `/v1/booking/bookings/${id}/sign`, { signer_name: 'Promotor Uji', accept_escrow_terms_version: V }, { 'idempotency-key': 's-1' });
    expect(ok.statusCode).toBe(200);
    expect(Number((await t.q(`SELECT count(*) n FROM signatures WHERE contract_id=$1`, [kid]))[0].n)).toBe(1);
    const rows = await accepts(kid);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ version: V, action: 'contract.sign', role: 'promotor', booking_id: id, doc_sha256: 'abc', actor_org_id: PORG, actor_org_role: 'OWNER' });
    expect((await t.q(`SELECT data FROM contract_audit WHERE contract_id=$1 AND action='sign'`, [kid]))[0].data).toMatchObject({ doc_sha256: 'abc', escrow_terms_version: V });
  });

  it('titik 2 tanda tangan OTP: versi salah ditolak SEBELUM OTP dikonsumsi (tidak ada tanda tangan)', async () => {
    const id = await booking('CONTRACT_SENT');
    const kid = await contractFor(id, 'AWAITING_PROMOTOR_SIGN');
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/contracts/${kid}/sign/verify-otp`, { code: '123456' });
    expect(no.statusCode).toBe(422);
    expect(no.json()).toMatchObject({ code: 'ESCROW_TERMS_REQUIRED', escrow_terms_version: V });
    expect(Number((await t.q(`SELECT count(*) n FROM signatures WHERE contract_id=$1`, [kid]))[0].n)).toBe(0);
    expect(Number((await t.q(`SELECT count(*) n FROM contract_audit WHERE contract_id=$1 AND action='sign.otp_failed'`, [kid]))[0].n)).toBe(0);
  });

  it('titik 4 show-done (pemicu pencairan): tanpa versi → 422, flag tidak berubah; dengan versi → tercatat', async () => {
    const id = await booking('SHOW_DAY', { dp_paid: 5_000_000, settlement_paid: 5_000_000 });
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/bookings/${id}/show-done`, {});
    expect(no.statusCode).toBe(422);
    expect((await t.q(`SELECT show_done_promotor FROM bookings WHERE id=$1`, [id]))[0].show_done_promotor).toBe(false);
    const ok = await post(promotor, `/v1/booking/bookings/${id}/show-done`, { accept_escrow_terms_version: V });
    expect(ok.statusCode).toBe(200);
    // Konfirmasi ulang oleh pihak yang sama: tidak ada aksi baru → tidak mencatat ulang.
    expect((await post(promotor, `/v1/booking/bookings/${id}/show-done`, { accept_escrow_terms_version: V })).statusCode).toBe(200);
    expect((await t.q(`SELECT show_done_promotor FROM bookings WHERE id=$1`, [id]))[0].show_done_promotor).toBe(true);
    expect((await accepts(id)).map((r) => [r.data.action, r.data.role])).toEqual([['release.confirm', 'promotor']]);
    expect((await accepts(id))[0].data).toMatchObject({ agreed_fee: 10_000_000, dp_paid: 5_000_000, settlement_paid: 5_000_000, actor_org_role: 'OWNER' });
  });

  it('titik 4 pembatalan/denda: tanpa versi → 422, status & event outbox tidak berubah; dengan versi → dibatalkan + persetujuan tercatat', async () => {
    const id = await booking('BOOKED', { dp_paid: 5_000_000 });
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await post(promotor, `/v1/booking/bookings/${id}/cancel`, { reason: 'Acara dibatalkan' });
    expect(no.statusCode).toBe(422);
    expect(no.json().code).toBe('ESCROW_TERMS_REQUIRED');
    expect(await status(id)).toBe('BOOKED');
    expect(Number((await t.q(`SELECT count(*) n FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id]))[0].n)).toBe(0);
    const ok = await post(promotor, `/v1/booking/bookings/${id}/cancel`, { reason: 'Acara dibatalkan', accept_escrow_terms_version: V });
    expect(ok.statusCode).toBe(200);
    expect(await status(id)).toBe('CANCELLED_BY_PROMOTOR');
    expect(Number((await t.q(`SELECT count(*) n FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id]))[0].n)).toBe(1);
    expect((await accepts(id)).map((r) => r.data.action)).toEqual(['booking.cancel']);
    expect((await accepts(id))[0].data).toMatchObject({ days_before_event: expect.any(Number), dp_paid: 5_000_000, agreed_fee: 10_000_000, rule: 'PROMOTOR_GT_30D', to_artist: 2_500_000, refund_to_promotor: 2_500_000, artist_penalty: 0, force_majeure: false });
  });

  it('urutan gerbang cancel: status final → 409 dan FM tanpa bukti → 422 biasa; keduanya TIDAK menulis persetujuan', async () => {
    const done = await booking('CANCELLED_BY_PROMOTOR');
    const fm = await booking('BOOKED', { dp_paid: 5_000_000 });
    settings.apply({ 'legal.escrow_terms_version': V });
    const r1 = await post(promotor, `/v1/booking/bookings/${done}/cancel`, { reason: 'Batal lagi', accept_escrow_terms_version: V });
    expect(r1.statusCode).toBe(409);
    const r1b = await post(promotor, `/v1/booking/bookings/${done}/cancel`, { reason: 'Batal lagi' }); // tanpa versi pun 409 lebih dulu
    expect(r1b.statusCode).toBe(409);
    const r2 = await post(promotor, `/v1/booking/bookings/${fm}/cancel`, { reason: 'Hujan badai', force_majeure: true, evidence: 'pendek', accept_escrow_terms_version: V });
    expect(r2.statusCode).toBe(422);
    expect(r2.json().code).not.toBe('ESCROW_TERMS_REQUIRED');
    expect(await accepts(done)).toHaveLength(0);
    expect(await accepts(fm)).toHaveLength(0);
    expect(await status(fm)).toBe('BOOKED');
    const r3 = await post(promotor, `/v1/booking/bookings/${fm}/cancel`, { reason: 'Hujan badai', force_majeure: true, evidence: 'Surat BMKG nomor 123 terlampir resmi', incurred_costs: 1_000_000, accept_escrow_terms_version: V });
    expect(r3.statusCode).toBe(200);
    expect((await accepts(fm))[0].data).toMatchObject({ force_majeure: true, claimed_costs: 1_000_000 });
  });

  it('pembatalan sebelum kontrak sah (tanpa dana) tidak digerbang', async () => {
    const id = await booking('NEGOTIATING');
    settings.apply({ 'legal.escrow_terms_version': V });
    const r = await post(promotor, `/v1/booking/bookings/${id}/cancel`, { reason: 'Batal negosiasi' });
    expect(r.statusCode).toBe(200);
    expect(await status(id)).toBe('WITHDRAWN');
    expect(await accepts(id)).toHaveLength(0);
  });

  it('konkurensi: dua pembatalan bersamaan dengan versi → tepat satu sukses, satu persetujuan, satu event (tanpa efek ganda)', async () => {
    const id = await booking('BOOKED', { dp_paid: 5_000_000 });
    settings.apply({ 'legal.escrow_terms_version': V });
    const body = { reason: 'Acara dibatalkan', accept_escrow_terms_version: V };
    const [a, b] = await Promise.all([post(promotor, `/v1/booking/bookings/${id}/cancel`, body), post(promotor, `/v1/booking/bookings/${id}/cancel`, body)]);
    // Yang kalah balapan: 409 (bukan 500 — regresi: assertTransition dulu melempar Error biasa).
    
    expect([a.statusCode, b.statusCode].find((c) => c !== 200)).toBe(409);
    expect(await accepts(id)).toHaveLength(1);
    expect(Number((await t.q(`SELECT count(*) n FROM outbox WHERE topic='booking.cancelled' AND key=$1`, [id]))[0].n)).toBe(1);
  });

  it('catatan persetujuan append-only: UPDATE/DELETE ditolak trigger', async () => {
    const id = await booking('SHOW_DAY');
    settings.apply({ 'legal.escrow_terms_version': V });
    await post(manager, `/v1/booking/bookings/${id}/show-done`, { accept_escrow_terms_version: V });
    await expect(t.q(`UPDATE audit_logs SET data='{}' WHERE action='escrow_terms.accept'`)).rejects.toThrow();
    await expect(t.q(`DELETE FROM audit_logs WHERE action='escrow_terms.accept'`)).rejects.toThrow();
  });
});
