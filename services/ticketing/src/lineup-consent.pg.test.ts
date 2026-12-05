// B3b (#12): artis menyetujui pencantuman di line-up sebelum tampil publik & dinotifikasi ke follower.
// Postgres ASLI — berjalan hanya bila RAVE_PG_TEST_URL diisi (schema acak dibuat & dihapus).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const ORG = '0190a000-0000-7000-8000-0000000f0001'; // org promotor
const PROMOTOR = '0190a000-0000-7000-8000-0000000f0011';
const ARTIST_USER = '0190a000-0000-7000-8000-0000000f0012';
const OWN_ARTIST = '0190a000-0000-7000-8000-0000000f00a1'; // dikelola promotor sendiri
const OTHER = '0190a000-0000-7000-8000-0000000f00a2'; // artis lain
const STRANGER_ARTIST = '0190a000-0000-7000-8000-0000000f00a3';

describe.skipIf(!PG_URL)('ticketing: persetujuan artis untuk line-up (Postgres asli)', () => {
  const schema = `tl_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 3, options: `-c search_path=${schema},public` });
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
    await pool.query(`INSERT INTO artists (id, name, slug) VALUES ($1,'Sendiri','sendiri'), ($2,'Lain','lain'), ($3,'Asing','asing')`, [OWN_ARTIST, OTHER, STRANGER_ARTIST]);
    app = await testApp((a) => routes(a, { db, log: { warn() {}, info() {}, error() {} } } as any));
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const promotor = () => authAs({ sub: PROMOTOR, name: 'Promotor', kyc: true, orgs: [{ id: ORG, type: 'PROMOTOR', role: 'OWNER' }, { id: '0190a000-0000-7000-8000-0000000f0002', type: 'ARTIST', role: 'OWNER', artistId: OWN_ARTIST }] });
  const artist = () => authAs({ sub: ARTIST_USER, name: 'Artis', kyc: true, orgs: [{ id: '0190a000-0000-7000-8000-0000000f0003', type: 'ARTIST', role: 'OWNER', artistId: OTHER }] });
  const outbox = async (topic: string) => (await pool.query(`SELECT payload FROM outbox WHERE topic = $1 ORDER BY id`, [topic])).rows.map((r) => r.payload);

  let eventId = '';
  it('artis yang dikelola sendiri langsung masuk; artis lain PENDING & belum tampil publik', async () => {
    const start = new Date(Date.now() + 7 * 86400_000);
    const r = await app.inject({
      method: 'POST',
      url: '/v1/ticketing/events',
      headers: await promotor(),
      payload: {
        org_id: ORG, title: 'Konser Uji Line-up', city: 'Bandung', venue_name: 'Aula Uji',
        starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 3 * 3600_000).toISOString(),
        artist_ids: [OWN_ARTIST, OTHER], ticket_types: [{ name: 'Reguler', price: 50000, quota: 10 }],
      },
    });
    expect(r.statusCode).toBe(201);
    eventId = r.json().id;
    expect(r.json().artists.map((a: any) => a.id)).toEqual([OWN_ARTIST]);
    const lineup = (await app.inject({ method: 'GET', url: `/v1/ticketing/events/${eventId}/lineup`, headers: await promotor() })).json();
    expect(lineup.requests).toEqual([expect.objectContaining({ artist_id: OTHER, status: 'PENDING' })]);
    expect(await outbox('ticketing.event.artist_requested')).toEqual([expect.objectContaining({ eventId, artistId: OTHER })]);
  });

  it('publish tidak memberi tahu follower artis yang belum menyetujui', async () => {
    const r = await app.inject({ method: 'POST', url: `/v1/ticketing/events/${eventId}/publish`, headers: await promotor() });
    expect(r.statusCode).toBe(200);
    expect((await outbox('ticketing.event.published'))[0].artistIds).toEqual([OWN_ARTIST]);
    expect(await outbox('ticketing.event.artist_approved')).toEqual([]);
  });

  it('hanya pengelola artis yang boleh menyetujui; promotor & artis lain ditolak (403)', async () => {
    const url = `/v1/ticketing/events/${eventId}/lineup/${OTHER}/approve`;
    expect((await app.inject({ method: 'POST', url, headers: await promotor() })).statusCode).toBe(403);
    const wrong = `/v1/ticketing/events/${eventId}/lineup/${STRANGER_ARTIST}/approve`;
    expect((await app.inject({ method: 'POST', url: wrong, headers: await artist() })).statusCode).toBe(403);
  });

  it('artis melihat permintaan masuk, menyetujui → tampil di line-up & event artist_approved (sekali)', async () => {
    const inbox = (await app.inject({ method: 'GET', url: '/v1/ticketing/lineup-requests', headers: await artist() })).json();
    expect(inbox.data).toEqual([expect.objectContaining({ event_id: eventId, artist_id: OTHER })]);
    const url = `/v1/ticketing/events/${eventId}/lineup/${OTHER}/approve`;
    expect((await app.inject({ method: 'POST', url, headers: await artist() })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers: await artist() })).statusCode).toBe(404); // sudah diputuskan
    const pub = (await app.inject({ method: 'GET', url: `/v1/ticketing/events/${eventId}` })).json();
    expect(pub.artists.map((a: any) => a.id).sort()).toEqual([OWN_ARTIST, OTHER].sort());
    expect(await outbox('ticketing.event.artist_approved')).toEqual([expect.objectContaining({ eventId, artistId: OTHER })]);
  });

  it('penolakan: artis tidak muncul; promotor melihat DECLINED; meminta ulang → PENDING lagi', async () => {
    const start = new Date(Date.now() + 9 * 86400_000);
    const mk = await app.inject({
      method: 'POST', url: '/v1/ticketing/events', headers: await promotor(),
      payload: { org_id: ORG, title: 'Konser Tolak', city: 'Bandung', venue_name: 'Aula Dua', starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 3 * 3600_000).toISOString(), artist_ids: [OTHER] },
    });
    const id = mk.json().id;
    expect(mk.json().artists).toEqual([]);
    const dec = await app.inject({ method: 'POST', url: `/v1/ticketing/events/${id}/lineup/${OTHER}/decline`, headers: await artist(), payload: { note: 'Jadwal bentrok' } });
    expect(dec.statusCode).toBe(200);
    const l1 = (await app.inject({ method: 'GET', url: `/v1/ticketing/events/${id}/lineup`, headers: await promotor() })).json();
    expect(l1.requests).toEqual([expect.objectContaining({ artist_id: OTHER, status: 'DECLINED', note: 'Jadwal bentrok' })]);
    // simpan ulang daftar yang sama tidak mengubah keputusan; hapus lalu tambah ulang = permintaan baru
    await app.inject({ method: 'PATCH', url: `/v1/ticketing/events/${id}`, headers: await promotor(), payload: { artist_ids: [OTHER] } });
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${id}/lineup`, headers: await promotor() })).json().requests[0].status).toBe('PENDING');
    await app.inject({ method: 'PATCH', url: `/v1/ticketing/events/${id}`, headers: await promotor(), payload: { artist_ids: [] } });
    expect((await app.inject({ method: 'GET', url: `/v1/ticketing/events/${id}/lineup`, headers: await promotor() })).json().requests).toEqual([]);
  });
});
