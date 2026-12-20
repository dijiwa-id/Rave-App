// #36 tahap B: ruang tunggu penjualan tiket (ADR-0005). Postgres ASLI (RAVE_PG_TEST_URL; schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const finance = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  callService: vi.fn(async () => {
    finance.calls++;
    return { id: '0190a000-0000-7000-8000-00000000ffff', amount: 1, status: 'PENDING' };
  }),
}));

import { migrate, settings, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';
import { admitEvent, admitJob, purgeWaitingRoom, refreshEstimate, waitingRoomActive } from './waiting-room.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const id = (n: number) => `0190a000-0000-7000-8000-0000000d${String(n).padStart(4, '0')}`;
const EV = id(1);
const EV2 = id(2);
const T_FREE = id(10);
const T_PAID = id(11);
const T2 = id(12);
const ORG = id(20);
const user = (n: number) => id(100 + n);
const ADMIN = id(900);

const ON = { 'ticketing.waiting_room_enabled': true, 'ticketing.waiting_room_quota_threshold': 1000, 'ticketing.waiting_room_admit_per_minute': 300, 'ticketing.waiting_room_admission_minutes': 10 };
const OFF = { ...ON, 'ticketing.waiting_room_enabled': false };

describe('waitingRoomActive (aturan murni)', () => {
  const s = { enabled: true, threshold: 1000 };
  it('saklar global mati mengalahkan semuanya (termasuk mode on)', () => {
    for (const m of ['auto', 'on', 'off']) expect(waitingRoomActive(m, 5000, { ...s, enabled: false })).toBe(false);
  });
  it('auto mengikuti ambang (>=); on/off memaksa', () => {
    expect(waitingRoomActive('auto', 999, s)).toBe(false);
    expect(waitingRoomActive('auto', 1000, s)).toBe(true);
    expect(waitingRoomActive('on', 1, s)).toBe(true);
    expect(waitingRoomActive('off', 100000, s)).toBe(false);
  });
});

// Timeout longgar: tes ini mengerjakan puluhan—ratusan permintaan berurutan; di suite penuh paralel (CPU/Postgres berbagi) lebih dari 5 dtk bawaan
// tanpa ada yang salah. Batas lama = flake beban, bukan bug; tes yang benar-benar menggantung tetap gagal di 60 dtk.
describe.skipIf(!PG_URL)('ticketing: ruang tunggu (Postgres asli)', { timeout: 60_000 }, () => {
  const schema = `tw_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    settings.apply(OFF);
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  // Event & kategori segar tiap tes: kuota 2000 (>= ambang), penjualan sudah dibuka, mode auto.
  beforeEach(async () => {
    settings.apply(ON);
    finance.calls = 0;
    await pool.query(`TRUNCATE waiting_room_entries, waiting_rooms, idempotency_keys, order_items, tickets, orders, ticket_types, events, suspended_users, outbox CASCADE`);
    const start = new Date(Date.now() + 7 * 86400_000);
    for (const [ev, slug] of [[EV, 'wr-a'], [EV2, 'wr-b']] as const)
      await pool.query(
        `INSERT INTO events (id, slug, org_id, title, city, venue_name, starts_at, ends_at, status, created_by) VALUES ($1,$2,$3,'Konser','Bandung','Aula',$4,$5,'PUBLISHED',$3)`,
        [ev, slug, ORG, start, new Date(start.getTime() + 3 * 3600_000)],
      );
    await pool.query(
      `INSERT INTO ticket_types (id, event_id, name, price, quota, max_per_account) VALUES ($1,$3,'Gratis',0,1000,4), ($2,$3,'Reguler',50000,1000,4), ($4,$5,'Kecil',0,10,4)`,
      [T_FREE, T_PAID, EV, T2, EV2],
    );
  }, 60_000);

  const H = async (sub: string, extra: Record<string, unknown> = {}) => authAs({ sub, name: 'Raka', ...extra } as any);
  const join = async (u: string, ev = EV) => app.inject({ method: 'POST', url: `/v1/ticketing/events/${ev}/queue`, headers: await H(u) });
  const status = async (u: string, ev = EV) => app.inject({ method: 'GET', url: `/v1/ticketing/events/${ev}/queue`, headers: await H(u) });
  const order = async (u: string, key: string, type = T_FREE, ev = EV) =>
    app.inject({
      method: 'POST',
      url: '/v1/ticketing/orders',
      headers: { ...(await H(u)), 'idempotency-key': key, 'accept-language': 'en' },
      payload: { event_id: ev, items: [{ ticket_type_id: type, quantity: 1 }] },
    });
  const tick = (ev = EV, ago = 5) =>
    db.tx(async (tx) => {
      await tx.query(`UPDATE waiting_rooms SET updated_at = now() - make_interval(secs => $2) WHERE event_id = $1`, [ev, ago]);
      return admitEvent(tx as any, ev);
    });
  const admittedCount = async (ev = EV) => (await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries WHERE event_id = $1 AND admitted_at IS NOT NULL`, [ev])).rows[0].n as number;

  it('join idempoten per akun: dua kali / paralel = satu baris, rank tidak berubah', async () => {
    const a = await join(user(1));
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ status: 'waiting', position: 1, admitted_until: null });
    expect(a.json().retry_after_s).toBeGreaterThanOrEqual(5);
    const rank1 = (await pool.query(`SELECT rank FROM waiting_room_entries WHERE user_id = $1`, [user(1)])).rows[0].rank;
    const rs = await Promise.all([join(user(1)), join(user(1)), join(user(1)), join(user(2)), join(user(2))]);
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(2);
    expect((await pool.query(`SELECT rank FROM waiting_room_entries WHERE user_id = $1`, [user(1)])).rows[0].rank).toBe(rank1);
    expect((await status(user(2))).json().position).toBe(2);
  });

  it('sesudah penjualan dibuka: FIFO menurut waktu bergabung', async () => {
    for (const n of [3, 1, 2]) await join(user(n));
    expect((await status(user(3))).json().position).toBe(1);
    expect((await status(user(1))).json().position).toBe(2);
    expect((await status(user(2))).json().position).toBe(3);
  });

  it('sebelum dibuka: rank acak (bukan urutan gabung) dan SEMUA mendahului yang bergabung sesudah dibuka', async () => {
    await pool.query(`UPDATE ticket_types SET sale_starts_at = now() + interval '1 hour' WHERE event_id = $1`, [EV]);
    const early = Array.from({ length: 30 }, (_, i) => user(200 + i));
    for (const u of early) await join(u);
    const ranks = (await pool.query(`SELECT user_id, rank FROM waiting_room_entries ORDER BY joined_at, user_id`)).rows;
    expect(ranks.every((r) => r.rank >= -1 && r.rank < 0)).toBe(true);
    // urutan rank ≠ urutan bergabung (peluang kebetulan sama 1/30! ≈ 0)
    const byRank = [...ranks].sort((x, y) => x.rank - y.rank).map((r) => r.user_id);
    expect(byRank).not.toEqual(ranks.map((r) => r.user_id));
    // tick sebelum dibuka tidak mengizinkan siapa pun
    expect(await tick()).toBe(0);
    expect(await admittedCount()).toBe(0);
    // dibuka; peserta baru FIFO di belakang semua peserta awal
    await pool.query(`UPDATE ticket_types SET sale_starts_at = now() - interval '1 second' WHERE event_id = $1`, [EV]);
    await join(user(1));
    expect((await status(user(1))).json().position).toBe(31);
    // posisi peserta awal mengikuti rank acak
    const first = byRank[0];
    expect((await status(first)).json().position).toBe(1);
  });

  it('job mengizinkan admit_per_minute/12 per tick (300 → 25) menurut rank, dengan masa berlaku', async () => {
    for (let i = 0; i < 40; i++) await join(user(300 + i));
    expect(await tick()).toBe(25);
    expect(await admittedCount()).toBe(25);
    const adm = (await pool.query(`SELECT user_id, expires_at - admitted_at AS ttl FROM waiting_room_entries WHERE admitted_at IS NOT NULL`)).rows;
    expect(adm.every((r) => r.ttl.minutes === 10)).toBe(true);
    // yang diizinkan = 25 rank terkecil
    const waitingMin = (await pool.query(`SELECT min(rank) AS r FROM waiting_room_entries WHERE admitted_at IS NULL`)).rows[0].r;
    const admittedMax = (await pool.query(`SELECT max(rank) AS r FROM waiting_room_entries WHERE admitted_at IS NOT NULL`)).rows[0].r;
    expect(admittedMax).toBeLessThan(waitingMin);
    expect((await pool.query(`SELECT admitted_through FROM waiting_rooms WHERE event_id = $1`, [EV])).rows[0].admitted_through).toBe(admittedMax);
    // tick tanpa waktu terlewat tidak mengizinkan siapa pun (laju dijaga jam, bukan jumlah panggilan)
    expect(await tick(EV, 0)).toBe(0);
    expect(await tick()).toBe(15);
    expect(await admittedCount()).toBe(40);
    expect((await status(user(300))).json()).toMatchObject({ status: 'admitted', position: null });
  });

  it('tick terlambat dibatasi (maks 10 dtk ≈ 50 orang), bukan semburan', async () => {
    for (let i = 0; i < 80; i++) await join(user(400 + i));
    expect(await tick(EV, 3600)).toBe(50);
  });

  it('dua job bersamaan (dua replika) tidak melipatgandakan izin masuk', async () => {
    for (let i = 0; i < 60; i++) await join(user(500 + i));
    await pool.query(`UPDATE waiting_rooms SET updated_at = now() - interval '5 seconds' WHERE event_id = $1`, [EV]);
    const rs = await Promise.all([db.tx((tx) => admitEvent(tx as any, EV)), db.tx((tx) => admitEvent(tx as any, EV)), db.tx((tx) => admitEvent(tx as any, EV))]);
    expect(rs.reduce((a, b) => a + b, 0)).toBe(25);
    expect(await admittedCount()).toBe(25);
  });

  it('non-admitted ditolak 409 WAITING_ROOM (id/en); tidak ada order/reservasi/panggilan finance', async () => {
    const r = await order(user(1), 'k-1', T_PAID);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'WAITING_ROOM', queue_url: `/v1/ticketing/events/${EV}/queue`, status: 409 });
    expect(r.json().detail).toMatch(/waiting room/i);
    const idr = await app.inject({ method: 'POST', url: '/v1/ticketing/orders', headers: { ...(await H(user(1))), 'idempotency-key': 'k-1b' }, payload: { event_id: EV, items: [{ ticket_type_id: T_PAID, quantity: 1 }] } });
    expect(idr.json().detail).toMatch(/ruang tunggu/);
    expect((await pool.query(`SELECT count(*)::int AS n FROM orders`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT reserved FROM ticket_types WHERE id = $1`, [T_PAID])).rows[0].reserved).toBe(0);
    expect(finance.calls).toBe(0);
    // sudah bergabung tapi belum diizinkan → tetap ditolak
    await join(user(1));
    expect((await order(user(1), 'k-2', T_PAID)).statusCode).toBe(409);
  });

  it('admitted lolos (berbayar & gratis); kuota/ledger tidak berubah oleh gerbang', async () => {
    await join(user(1));
    await join(user(2));
    expect(await tick()).toBe(2);
    const paid = await order(user(1), 'a-1', T_PAID);
    expect(paid.statusCode).toBe(201);
    expect(paid.json().order.status).toBe('RESERVED');
    expect(finance.calls).toBe(1);
    const free = await order(user(2), 'a-2', T_FREE);
    expect(free.statusCode).toBe(201);
    expect(free.json().order.status).toBe('PAID');
    expect((await pool.query(`SELECT sold, reserved FROM ticket_types WHERE id = $1`, [T_PAID])).rows[0]).toEqual({ sold: 0, reserved: 1 });
  });

  it('replay Idempotency-Key melewati gerbang walau izin sudah kedaluwarsa; key baru ditolak', async () => {
    await join(user(1));
    await tick();
    const a = await order(user(1), 'r-1', T_FREE);
    expect(a.statusCode).toBe(201);
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes'`);
    const rep = await order(user(1), 'r-1', T_FREE);
    expect(rep.statusCode).toBe(201);
    expect(rep.headers['idempotent-replayed']).toBe('true');
    expect(rep.json().order.id).toBe(a.json().order.id);
    expect((await order(user(1), 'r-2', T_FREE)).statusCode).toBe(409);
    expect((await pool.query(`SELECT sold FROM ticket_types WHERE id = $1`, [T_FREE])).rows[0].sold).toBe(1);
  });

  it('order lanjutan (RESERVED, key sama, belum ada rekaman idempoten) melewati gerbang', async () => {
    await join(user(1));
    await tick();
    const a = await order(user(1), 'c-1', T_PAID);
    expect(a.statusCode).toBe(201);
    await pool.query(`DELETE FROM idempotency_keys`);
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes'`);
    const again = await order(user(1), 'c-1', T_PAID);
    expect(again.statusCode).toBe(201);
    expect(again.json().order.id).toBe(a.json().order.id);
    expect((await pool.query(`SELECT count(*)::int AS n FROM orders`)).rows[0].n).toBe(1);
  });

  it('kedaluwarsa: status expired, order ditolak, POST queue lagi → masuk ulang di belakang', async () => {
    await join(user(1));
    await tick();
    await join(user(2));
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE user_id = $1`, [user(1)]);
    expect((await status(user(1))).json()).toMatchObject({ status: 'expired', position: null, admitted_until: null });
    expect((await order(user(1), 'e-1')).statusCode).toBe(409);
    const re = await join(user(1));
    expect(re.json()).toMatchObject({ status: 'waiting', position: 2 }); // user(2) masih di depan
    // POST berulang pada entri yang masih valid tidak mengulang antrean
    await tick();
    const adm = (await status(user(2))).json();
    expect(adm.status).toBe('admitted');
    const before = (await pool.query(`SELECT rank, admitted_at FROM waiting_room_entries WHERE user_id = $1`, [user(2)])).rows[0];
    expect((await join(user(2))).json().status).toBe('admitted');
    expect((await pool.query(`SELECT rank, admitted_at FROM waiting_room_entries WHERE user_id = $1`, [user(2)])).rows[0]).toEqual(before);
  });

  it('mode per event dan saklar global', async () => {
    // auto + kuota 10 (< ambang 1000) → tidak aktif: tanpa gerbang
    expect((await order(user(1), 'm-1', T2, EV2)).statusCode).toBe(201);
    expect((await status(user(1), EV2)).json().status).toBe('inactive');
    // paksa on → aktif
    await pool.query(`UPDATE events SET waiting_room = 'on' WHERE id = $1`, [EV2]);
    expect((await order(user(2), 'm-2', T2, EV2)).json().code).toBe('WAITING_ROOM');
    // off pada event besar → tanpa gerbang
    await pool.query(`UPDATE events SET waiting_room = 'off' WHERE id = $1`, [EV]);
    expect((await order(user(2), 'm-3')).statusCode).toBe(201);
    expect((await status(user(2))).json().status).toBe('inactive');
    // ambang diturunkan → event kecil ber-mode auto ikut aktif
    await pool.query(`UPDATE events SET waiting_room = 'auto' WHERE id = $1`, [EV2]);
    settings.apply({ 'ticketing.waiting_room_quota_threshold': 10 });
    expect((await order(user(3), 'm-4', T2, EV2)).json().code).toBe('WAITING_ROOM');
    settings.apply({ 'ticketing.waiting_room_quota_threshold': 11 });
    expect((await order(user(3), 'm-5', T2, EV2)).statusCode).toBe(201);
    // saklar global mati: bahkan mode 'on' tidak menggerbangi, dan POST queue tidak membuat baris
    await pool.query(`UPDATE events SET waiting_room = 'on'`);
    settings.apply(OFF);
    expect((await order(user(4), 'm-6')).statusCode).toBe(201);
    const j = await join(user(4));
    expect(j.json().status).toBe('inactive');
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(0);
  });

  it('job tidak mengizinkan saat saklar mati / mode off; admitJob.run melewati saat mati', async () => {
    await join(user(1));
    settings.apply(OFF);
    await admitJob.run({ db, log: { info() {}, warn() {}, error() {} } } as any);
    expect(await admittedCount()).toBe(0);
    settings.apply(ON);
    await pool.query(`UPDATE events SET waiting_room = 'off' WHERE id = $1`, [EV]);
    expect(await tick()).toBe(0);
    await pool.query(`UPDATE events SET waiting_room = 'auto' WHERE id = $1`, [EV]);
    await pool.query(`UPDATE waiting_rooms SET updated_at = now() - interval '5 seconds'`);
    await admitJob.run({ db, log: { info() {}, warn() {}, error() {} } } as any);
    expect(await admittedCount()).toBe(1);
  });

  it('kuota habis → sold_out (status & job berhenti mengizinkan)', async () => {
    await pool.query(`UPDATE events SET waiting_room = 'on' WHERE id = $1`, [EV2]);
    await join(user(1), EV2);
    await join(user(2), EV2);
    await tick(EV2);
    expect((await status(user(1), EV2)).json().status).toBe('admitted');
    await join(user(3), EV2);
    await pool.query(`UPDATE ticket_types SET sold = 6, reserved = 4 WHERE id = $1`, [T2]);
    expect((await status(user(3), EV2)).json()).toMatchObject({ status: 'sold_out', position: null });
    expect(await tick(EV2)).toBe(0);
    expect(await admittedCount(EV2)).toBe(2);
    // yang sudah diizinkan tetap admitted; order ditolak oleh kuota (bukan gerbang)
    const o = await order(user(1), 's-1', T2, EV2);
    expect(o.statusCode).toBe(409);
    expect(o.json().code).toBeUndefined();
    // reservasi dilepas → antrean jalan lagi
    await pool.query(`UPDATE ticket_types SET reserved = 0 WHERE id = $1`, [T2]);
    expect(await tick(EV2)).toBe(1);
  });

  it('akun ditangguhkan ditolak join (403) dan order', async () => {
    await pool.query(`INSERT INTO suspended_users (user_id) VALUES ($1)`, [user(1)]);
    const r = await join(user(1));
    expect(r.statusCode).toBe(403);
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(0);
    expect((await order(user(1), 'x-1')).statusCode).toBe(403);
  });

  it('auth wajib; event tak dikenal 404; id bukan uuid 404; event bukan PUBLISHED 404', async () => {
    expect((await app.inject({ method: 'POST', url: `/v1/ticketing/events/${EV}/queue` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}/queue` })).statusCode).toBe(401);
    expect((await join(user(1), id(999))).statusCode).toBe(404);
    expect((await join(user(1), 'bukan-uuid')).statusCode).toBe(404);
    await pool.query(`UPDATE events SET status = 'DRAFT' WHERE id = $1`, [EV]);
    expect((await join(user(1))).statusCode).toBe(404); // S1: bukan PUBLISHED → 404, sama dengan GET event publik
    expect((await status(user(1))).statusCode).toBe(404);
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(0);
  });

  it('event publik memuat waiting_room_active; mode hanya untuk admin/anggota org', async () => {
    const pub = await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}` });
    expect(pub.json().waiting_room_active).toBe(true);
    expect(pub.json().waiting_room).toBeUndefined();
    const fan = await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}`, headers: await H(user(1)) });
    expect(fan.json().waiting_room).toBeUndefined();
    const adm = await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}`, headers: await H(ADMIN, { roles: ['admin'], admin_role: 'OPS' }) });
    expect(adm.json()).toMatchObject({ waiting_room: 'auto', waiting_room_active: true });
    const owner = await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}`, headers: await H(user(5), { orgs: [{ id: ORG, type: 'PROMOTOR', role: 'OWNER' }] }) });
    expect(owner.json().waiting_room).toBe('auto');
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV2}` })).json().waiting_room_active).toBe(false);
    settings.apply(OFF);
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${EV}` })).json().waiting_room_active).toBe(false);
  });

  it('PATCH admin: hanya Super Admin/OPS, tervalidasi, tercatat audit, idempoten', async () => {
    const patch = async (headers: Record<string, string>, body: unknown, ev = EV2) =>
      app.inject({ method: 'PATCH', url: `/v1/admin/ticketing/events/${ev}/waiting-room`, headers, payload: body as any });
    expect((await patch(await H(user(1)), { mode: 'on' })).statusCode).toBe(403);
    expect((await patch(await H(user(1), { orgs: [{ id: ORG, type: 'PROMOTOR', role: 'OWNER' }] }), { mode: 'on' })).statusCode).toBe(403);
    for (const role of ['FINANCE', 'SUPPORT', 'CONTENT_QC', 'LEGAL', 'EDITORIAL']) expect((await patch(await H(ADMIN, { roles: ['admin'], admin_role: role }), { mode: 'on' })).statusCode).toBe(403);
    const ops = await H(ADMIN, { roles: ['admin'], admin_role: 'OPS' });
    expect((await patch(ops, { mode: 'bebas' })).statusCode).toBe(400);
    expect((await patch(ops, { mode: 'on' }, id(998))).statusCode).toBe(404);
    const r = await patch(ops, { mode: 'on', note: 'Konser besar' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ waiting_room: 'on', waiting_room_active: true });
    expect((await pool.query(`SELECT waiting_room FROM events WHERE id = $1`, [EV2])).rows[0].waiting_room).toBe('on');
    expect((await patch(ops, { mode: 'on' })).statusCode).toBe(200); // ulang: tanpa audit ganda
    const sa = await H(ADMIN, { roles: ['admin', 'superadmin'], admin_role: 'SUPER_ADMIN' });
    expect((await patch(sa, { mode: 'auto' })).json()).toEqual({ waiting_room: 'auto', waiting_room_active: false });
    const audits = (await pool.query(`SELECT actor_id, action, entity_id, data FROM audit_logs WHERE action = 'event.waiting_room.set' ORDER BY created_at`)).rows;
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ actor_id: ADMIN, entity_id: EV2, data: { from: 'auto', to: 'on', note: 'Konser besar' } });
    expect(audits[1].data).toMatchObject({ from: 'on', to: 'auto' });
  });

  it('posisi > 1.000 berupa estimasi bulat dari kuantil yang dihitung job; ≤ 1.000 persis; poll tidak menghitung kuantil', async () => {
    await pool.query(
      `INSERT INTO waiting_room_entries (event_id, user_id, rank) SELECT $1, ('0190a000-0000-7000-8000-' || lpad(g::text, 12, '0'))::uuid, 1000 + g FROM generate_series(1, 12000) g`,
      [EV],
    );
    await pool.query(`INSERT INTO waiting_rooms (event_id) VALUES ($1) ON CONFLICT DO NOTHING`, [EV]);
    await join(user(1)); // di belakang 12.000 peserta (FIFO: rank = epoch > 1000+g)
    // sebelum job menghitung: batas bawah jujur, bukan angka kosong
    const pre = (await status(user(1))).json();
    expect(pre.position).toBeGreaterThan(1000);
    // job menyimpan kuantil di waiting_rooms; banyak poll paralel hanya membaca baris itu
    await db.tx((tx) => refreshEstimate(tx as any, EV));
    const wr = (await pool.query(`SELECT queue_total, array_length(queue_bounds, 1) AS nb FROM waiting_rooms WHERE event_id = $1`, [EV])).rows[0];
    expect(wr).toMatchObject({ queue_total: 12001, nb: 100 });
    const far = (await status(user(1))).json();
    expect(far.status).toBe('waiting');
    expect(far.position % 100).toBe(0);
    expect(far.position).toBeGreaterThanOrEqual(11_000);
    expect(far.position).toBeLessThanOrEqual(13_000);
    expect(far.retry_after_s).toBe(30);
    const polls = await Promise.all(Array.from({ length: 20 }, () => status(user(1))));
    expect(polls.every((r) => r.json().position === far.position)).toBe(true);
    // peserta ke-500 persis; ke-3.000 (> 1.000) → estimasi bulat, retry ≥ 15 dtk
    expect((await status('0190a000-0000-7000-8000-' + String(500).padStart(12, '0'))).json()).toMatchObject({ status: 'waiting', position: 500 });
    const mid = (await status('0190a000-0000-7000-8000-' + String(6000).padStart(12, '0'))).json();
    expect(mid.position).toBeGreaterThan(1000);
    expect(mid.position % 100).toBe(0);
    expect(mid.retry_after_s).toBeGreaterThanOrEqual(15);
    // antrean kembali kecil → estimasi dibuang
    await pool.query(`DELETE FROM waiting_room_entries WHERE event_id = $1 AND user_id <> $2`, [EV, user(1)]);
    await db.tx((tx) => refreshEstimate(tx as any, EV));
    expect((await pool.query(`SELECT queue_total FROM waiting_rooms WHERE event_id = $1`, [EV])).rows[0].queue_total).toBeNull();
    expect((await status(user(1))).json().position).toBe(1);
  });

  it('S2: join pertama ke antrean kosong mereset jam laju (tidak ada semburan dari "waktu terlewat")', async () => {
    await join(user(1));
    await pool.query(`DELETE FROM waiting_room_entries WHERE event_id = $1`, [EV]);
    await pool.query(`UPDATE waiting_rooms SET updated_at = now() - interval '1 hour' WHERE event_id = $1`, [EV]);
    for (let i = 0; i < 30; i++) await join(user(10 + i)); // join pertama mereset; berikutnya tidak
    const el = (await pool.query(`SELECT extract(epoch FROM now() - updated_at)::float8 AS s FROM waiting_rooms WHERE event_id = $1`, [EV])).rows[0].s;
    expect(el).toBeLessThan(5);
    expect(await db.tx((tx) => admitEvent(tx as any, EV))).toBeLessThan(10); // hanya waktu sejak join pertama (tanpa reset: 50 = tutup 10 dtk)
  });

  it('S3: k dibatasi sisa kuota dikurangi izin aktif yang belum membeli', async () => {
    await pool.query(`UPDATE ticket_types SET quota = 1000, sold = 1000 WHERE id = $1`, [T_PAID]);
    await pool.query(`UPDATE ticket_types SET quota = 1000, sold = 990 WHERE id = $1`, [T_FREE]); // sisa total = 10
    for (let i = 0; i < 40; i++) await join(user(600 + i));
    expect(await tick()).toBe(10); // k=25 → dibatasi sisa 10
    expect(await tick()).toBe(0); // 10 izin aktif belum membeli → tidak ada yang ditambah
    // satu pemegang izin membeli (order RESERVED) → slot dihitung terpakai, bukan "dipegang"; sisa kuota ikut turun lewat reserved
    await pool.query(`UPDATE ticket_types SET reserved = 1 WHERE id = $1`, [T_FREE]);
    await pool.query(`INSERT INTO orders (id, event_id, user_id, holder_name, total, status, reserved_until) SELECT '0190a000-0000-7000-8000-00000000f001', $1, user_id, 'X', 0, 'RESERVED', now() + interval '10 minutes' FROM waiting_room_entries WHERE admitted_at IS NOT NULL LIMIT 1`, [EV]);
    expect(await tick()).toBe(0); // sisa 9, dipegang 9 (1 sudah membeli)
    expect(await admittedCount()).toBe(10);
  });

  it('P3: retensi menghapus entri kedaluwarsa > 1 hari & milik event usai/batal > 1 hari; join event yang sudah dimulai → 422', async () => {
    for (const n of [1, 2, 3]) await join(user(n));
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = now() - interval '3 days', expires_at = now() - interval '2 days' WHERE user_id = $1`, [user(1)]);
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE user_id = $1`, [user(2)]); // baru kedaluwarsa: tetap
    expect(await db.tx((tx) => purgeWaitingRoom(tx as any))).toMatchObject({ entries: 1 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(2);
    await join(user(7), EV2); // EV2 kecil (quota 10 < ambang) → tidak membuat entri; paksa mode on
    await pool.query(`UPDATE events SET waiting_room = 'on' WHERE id = $1`, [EV2]);
    await join(user(7), EV2);
    await pool.query(`UPDATE events SET status = 'CANCELLED', cancelled_at = now() - interval '2 days' WHERE id = $1`, [EV2]);
    await pool.query(`UPDATE events SET starts_at = now() - interval '4 days', ends_at = now() - interval '3 days' WHERE id = $1`, [EV]);
    const r = await db.tx((tx) => purgeWaitingRoom(tx as any));
    expect(r.entries).toBe(3);
    expect(r.rooms).toBe(2);
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(0);
    expect(await db.tx((tx) => purgeWaitingRoom(tx as any))).toEqual({ entries: 0, rooms: 0 }); // idempoten
    // event sudah dimulai (masih PUBLISHED) → join ditolak 422, GET inactive
    await pool.query(`UPDATE events SET starts_at = now() - interval '1 hour', ends_at = now() + interval '2 hours' WHERE id = $1`, [EV]);
    expect((await join(user(8))).statusCode).toBe(422);
    expect((await status(user(8))).json().status).toBe('inactive');
    expect((await pool.query(`SELECT count(*)::int AS n FROM waiting_room_entries`)).rows[0].n).toBe(0);
  });

  it('simulasi lonjakan: 200 pembeli paralel → hanya yang diizinkan lolos, tidak ada oversell', async () => {
    await pool.query(`UPDATE ticket_types SET quota = 40 WHERE id = $1`, [T_FREE]);
    await pool.query(`UPDATE ticket_types SET quota = 2000 WHERE id = $1`, [T_PAID]); // total ≥ ambang tetap
    await pool.query(`UPDATE events SET waiting_room = 'on' WHERE id = $1`, [EV]);
    const users = Array.from({ length: 200 }, (_, i) => user(600 + i));
    await Promise.all(users.map((u) => join(u)));
    // 8 tick × 25 = 200 → semua akhirnya diizinkan, tapi kuota hanya 40
    for (let i = 0; i < 8; i++) await tick();
    const rs = await Promise.all(users.map((u, i) => order(u, `z-${i}`, T_FREE)));
    expect(rs.filter((r) => r.statusCode === 201).length).toBe(40);
    expect(rs.filter((r) => r.statusCode === 409).length).toBe(160);
    expect((await pool.query(`SELECT sold, reserved FROM ticket_types WHERE id = $1`, [T_FREE])).rows[0]).toEqual({ sold: 40, reserved: 0 });
  }, 60_000);

  it('izin ticketing.manage: ada di registri, default OPS, Super Admin otomatis; peran lain tidak', async () => {
    const { ADMIN_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, adminPermissions } = await import('@rave/domain/settings');
    expect(ADMIN_PERMISSIONS['ticketing.manage'].label).toMatch(/ruang tunggu/i);
    expect(DEFAULT_ROLE_PERMISSIONS.OPS).toContain('ticketing.manage');
    for (const r of ['CONTENT_QC', 'FINANCE', 'LEGAL', 'SUPPORT', 'EDITORIAL'] as const) expect(DEFAULT_ROLE_PERMISSIONS[r]).not.toContain('ticketing.manage');
    expect(adminPermissions('SUPER_ADMIN', () => undefined)).toContain('ticketing.manage');
  });

  it('GET admin events: izin, filter default, hitungan antrean, paginasi, q & scope', async () => {
    const list = async (headers: Record<string, string>, qs = '') => app.inject({ method: 'GET', url: `/v1/admin/ticketing/events${qs}`, headers });
    const ops = await H(ADMIN, { roles: ['admin'], admin_role: 'OPS' });
    expect((await list(await H(user(1)))).statusCode).toBe(403);
    expect((await list(await H(ADMIN, { roles: ['admin'], admin_role: 'FINANCE' }))).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/ticketing/events' })).statusCode).toBe(401);
    // antrean: 2 menunggu, 1 diizinkan di EV
    for (const n of [1, 2, 3]) await join(user(n));
    await tick(EV, 0.2 * 12); // 300/mnt × 2,4 dtk = 12 orang → semua 3 diizinkan; kembalikan 1 ke antrean di bawah
    await pool.query(`UPDATE waiting_room_entries SET admitted_at = NULL, expires_at = NULL WHERE user_id IN ($1,$2)`, [user(2), user(3)]);
    await pool.query(`UPDATE events SET starts_at = now() + interval '1 day', ends_at = now() + interval '2 days' WHERE id = $1`, [EV]);
    await pool.query(`UPDATE ticket_types SET sold = 5, reserved = 2 WHERE id = $1`, [T_PAID]);
    await pool.query(`UPDATE events SET status = 'DRAFT', slug = 'wr-draft' WHERE id = $1`, [EV2]);
    const r = await list(ops);
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toHaveLength(1); // DRAFT disembunyikan secara bawaan
    expect(r.json().data[0]).toMatchObject({ id: EV, status: 'PUBLISHED', total_quota: 2000, sold: 5, reserved: 2, waiting_room: 'auto', waiting_room_active: true, queue_waiting: 2 });
    expect(r.json().next_cursor).toBeNull();
    // status eksplisit + q + urutan starts_at
    await pool.query(`UPDATE events SET status = 'PUBLISHED', title = 'Festival Dua', starts_at = now() + interval '12 hours' WHERE id = $1`, [EV2]);
    const all = (await list(ops)).json();
    expect(all.data.map((e: any) => e.id)).toEqual([EV2, EV]);
    expect(all.data[0]).toMatchObject({ waiting_room_active: false, total_quota: 10, queue_waiting: 0 });
    expect((await list(ops, '?q=festival')).json().data.map((e: any) => e.id)).toEqual([EV2]);
    expect((await list(ops, '?scope=bukan')).statusCode).toBe(400);
    // S4: % dan _ pada q literal (bukan wildcard); cursor sampah → 200 dari awal
    expect((await list(ops, '?q=%25')).json().data).toHaveLength(0);
    expect((await list(ops, '?q=Fest_val')).json().data).toHaveLength(0);
    expect((await list(ops, '?q=Festival_Dua')).json().data).toHaveLength(0);
    expect((await list(ops, '?cursor=LTU')).statusCode).toBe(200); // "-5"
    expect((await list(ops, '?cursor=MS41')).statusCode).toBe(200); // "1.5"
    expect((await list(ops, '?cursor=!!!')).statusCode).toBe(200);
    expect(all.data[0].slug).toBe('wr-draft');
    await pool.query(`UPDATE events SET status = 'CANCELLED' WHERE id = $1`, [EV2]);
    expect((await list(ops)).json().data.map((e: any) => e.id)).toEqual([EV]); // batal tidak tampil di 'upcoming'
    expect((await list(ops, '?scope=all')).json().data.map((e: any) => e.id)).toEqual([EV2, EV]);
    await pool.query(`UPDATE events SET status = 'PUBLISHED' WHERE id = $1`, [EV2]);
    const p1 = (await list(ops, '?limit=1')).json();
    expect(p1.data.map((e: any) => e.id)).toEqual([EV2]);
    expect(p1.next_cursor).toBeTruthy();
    expect((await list(ops, `?limit=1&cursor=${p1.next_cursor}`)).json().data.map((e: any) => e.id)).toEqual([EV]);
    // event lewat (ends_at lampau) tidak tampil secara bawaan
    await pool.query(`UPDATE events SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day' WHERE id = $1`, [EV2]);
    expect((await list(ops)).json().data.map((e: any) => e.id)).toEqual([EV]);
    expect((await list(ops, '?scope=all')).json().data.map((e: any) => e.id)).toEqual([EV2, EV]);
  });
});
