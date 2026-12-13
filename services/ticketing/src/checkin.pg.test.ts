// #26 tahap 2: inti check-in (online & sinkron offline) di Postgres ASLI — kunci gerbang, waktu scan, idempoten, konflik.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Db } from '@rave/service-kit';
import { rotatingCode, ticketGateKey } from '@rave/domain';
import { checkinOne } from './checkin.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('ticketing: check-in online & offline (Postgres asli)', () => {
  const schema = `chk_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const STAFF = uuidv7();
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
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
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const now = Date.now();
  let ev: any;
  async function setupEvent() {
    const id = uuidv7();
    const r = await pool.query(
      `INSERT INTO events (id, slug, org_id, created_by, title, city, venue_name, starts_at, ends_at, status)
       VALUES ($1,$2,$3,$4,'Uji Gate','Bandung','GOR', now() - interval '1 hour', now() + interval '3 hours', 'PUBLISHED') RETURNING *`,
      [id, `uji-${id}`, uuidv7(), STAFF],
    );
    return r.rows[0];
  }
  async function ticket(eventId: string) {
    const tt = uuidv7();
    await pool.query(`INSERT INTO ticket_types (id, event_id, name, price, quota) VALUES ($1,$2,'Reguler',0,100) ON CONFLICT DO NOTHING`, [tt, eventId]);
    const oid = uuidv7();
    await pool.query(`INSERT INTO orders (id, event_id, user_id, holder_name, status, total, reserved_until) VALUES ($1,$2,$3,'Sari','PAID',0, now())`, [oid, eventId, uuidv7()]);
    const id = uuidv7();
    const secret = `s-${id}`;
    await pool.query(`INSERT INTO tickets (id, order_id, event_id, ticket_type_id, user_id, holder_name, secret) VALUES ($1,$2,$3,$4,$5,'Sari',$6)`, [id, oid, eventId, tt, uuidv7(), secret]);
    return { id, key: ticketGateKey(secret), secret };
  }
  const run = (inp: any) => db.tx((tx: any) => checkinOne(tx, { event: ev, gate: 'Gate A', userId: STAFF, ...inp }));
  const payload = (t: { id: string; key: string }, at = now) => `RAVE1.${t.id}.${rotatingCode(t.key, at)}`;

  beforeAll(async () => {
    ev = await setupEvent();
  });

  it('online: kode dari kunci gerbang lolos; kode dari secret mentah ditolak', async () => {
    const t = await ticket(ev.id);
    expect((await run({ payload: `RAVE1.${t.id}.${rotatingCode(t.secret, now)}` })).reason).toBe('EXPIRED_CODE');
    expect((await run({ payload: payload(t) })).ok).toBe(true);
    const c = await row(`SELECT source, synced_at FROM checkins WHERE ticket_id=$1`, [t.id]);
    expect(c).toMatchObject({ source: 'online', synced_at: null });
  });

  it('offline: kode diverifikasi pada waktu scan (20 menit lalu), check-in tercatat dengan waktu scan', async () => {
    const t = await ticket(ev.id);
    const at = now - 20 * 60_000;
    const r = await run({ payload: payload(t, at), scannedAt: new Date(at), clientId: `c-${t.id}`, deviceId: 'dev-1' });
    expect(r.ok).toBe(true);
    const c = await row(`SELECT source, checked_in_at, synced_at FROM checkins WHERE ticket_id=$1`, [t.id]);
    expect(c.source).toBe('offline');
    expect(Math.abs(new Date(c.checked_in_at).getTime() - at)).toBeLessThan(1000);
    expect(c.synced_at).not.toBeNull();
  });

  it('sinkron ulang client_id yang sama → hasil sama (replayed), tanpa scan_attempts ganda', async () => {
    const t = await ticket(ev.id);
    const inp = { payload: payload(t), scannedAt: new Date(now), clientId: `dup-${t.id}`, deviceId: 'dev-1' };
    const a = await run(inp);
    const b = await run(inp);
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: true, replayed: true });
    expect(Number((await row(`SELECT count(*) AS n FROM scan_attempts WHERE client_id=$1`, [inp.clientId])).n)).toBe(1);
  });

  it('konflik antar-gate: dua perangkat offline meloloskan tiket sama → yang kedua DUPLICATE dengan gate pertama', async () => {
    const t = await ticket(ev.id);
    const first = await db.tx((tx: any) => checkinOne(tx, { event: ev, gate: 'Gate B', userId: STAFF, payload: payload(t, now - 60_000), scannedAt: new Date(now - 60_000), clientId: `g1-${t.id}` }));
    const second = await run({ payload: payload(t, now - 30_000), scannedAt: new Date(now - 30_000), clientId: `g2-${t.id}` });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: 'DUPLICATE', ticket: { gate: 'Gate B' } });
  });

  it('waktu scan tidak wajar (masa depan > 2 mnt / > 48 jam lalu) → BAD_TIME', async () => {
    const t = await ticket(ev.id);
    expect((await run({ payload: payload(t), scannedAt: new Date(now + 10 * 60_000), clientId: `f-${t.id}` })).reason).toBe('BAD_TIME');
    expect((await run({ payload: payload(t), scannedAt: new Date(now - 72 * 3600_000), clientId: `o-${t.id}` })).reason).toBe('BAD_TIME');
  });
});
