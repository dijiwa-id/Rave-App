// #24: jam tenang ditegakkan worker pengiriman + tautan berhenti langganan (Postgres ASLI, RAVE_PG_TEST_URL).
import pg from 'pg';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, uuidv7, type Db } from '@rave/service-kit';
import { deliveryJob } from './delivery.js';
import { routes } from './routes.js';
import { signUnsubscribe, verifyUnsubscribe } from './unsubscribe.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe('token berhenti langganan', () => {
  it('bulat-pulang, menolak token rusak / kategori asing', () => {
    const u = uuidv7();
    const t = signUnsubscribe(u, 'event');
    expect(verifyUnsubscribe(t)).toEqual({ userId: u, category: 'event' });
    expect(verifyUnsubscribe(t.slice(0, -2) + 'xx')).toBeNull();
    expect(verifyUnsubscribe(signUnsubscribe(u, 'bukan-kategori'))).toBeNull();
    expect(verifyUnsubscribe(undefined)).toBeNull();
    expect(verifyUnsubscribe('abc')).toBeNull();
  });
});

describe.skipIf(!PG_URL)('notification: jam tenang & berhenti langganan (Postgres asli)', () => {
  const schema = `nq_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
  const run = () => deliveryJob.run({ db, log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } } as any);
  const hourWib = async () => Number((await q(`SELECT extract(hour FROM now() AT TIME ZONE 'Asia/Jakarta')::int AS h`))[0].h);

  async function delivery(userId: string, category: string, channel = 'email') {
    const nid = uuidv7();
    await q(`INSERT INTO notifications (id, user_id, category, title, body) VALUES ($1,$2,$3,'T','B')`, [nid, userId, category]);
    return (await q(`INSERT INTO deliveries (notification_id, channel) VALUES ($1,$2) RETURNING id`, [nid, channel]))[0].id as string;
  }
  const state = async (id: string) => (await q(`SELECT status, next_attempt_at, (next_attempt_at - now()) AS wait FROM deliveries WHERE id=$1`, [id]))[0];

  beforeAll(async () => {
    // Panggilan antar-service (iam/catalog) tidak ada di tes ini: gagalkan seketika. Tanpa ini hasilnya bergantung lingkungan —
    // port yang tak berpendengar bisa langsung ditolak (cepat) atau menggantung sampai timeout 5 dtk (sandbox/firewall/WSL).
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed (tes: service lain tidak ada)'); });
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool, schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
        catch (e) { await c.query('ROLLBACK'); throw e; }
        finally { c.release(); }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  it('di dalam jendela tenang: email ditunda sampai jam akhir; kategori system dikecualikan', async () => {
    const h = await hourWib();
    const start = (h + 23) % 24; // jendela [h-1, h+2) — melewati tengah malam di beberapa jam, menguji cabang itu juga
    const end = (h + 2) % 24;
    const u = uuidv7();
    await q(`INSERT INTO preferences (user_id, category, email, quiet_start, quiet_end) VALUES ($1,'event',true,$2,$3),($1,'system',true,$2,$3)`, [u, start, end]);
    const ev = await delivery(u, 'event');
    const sys = await delivery(u, 'system');
    await run();
    const e = await state(ev);
    expect(e.status).toBe('PENDING');
    expect(e.next_attempt_at).not.toBeNull();
    // Tertunda sampai jam `end` WIB: antara 1 dan 2 jam lagi (h→end = 2 jam, dikurangi menit berjalan).
    const mins = Number(e.wait.hours ?? 0) * 60 + Number(e.wait.minutes ?? 0);
    expect(mins).toBeGreaterThan(55);
    expect(mins).toBeLessThanOrEqual(120);
    // `system` tidak ditunda berjam-jam (paling jauh backoff pengiriman 30 dtk karena iam tidak ada di tes).
    const s = await state(sys);
    expect(!s.next_attempt_at || Number(s.wait.hours ?? 0) === 0).toBe(true);
  });

  it('di luar jendela tenang tidak ditunda', async () => {
    const h = await hourWib();
    const u = uuidv7();
    await q(`INSERT INTO preferences (user_id, category, email, quiet_start, quiet_end) VALUES ($1,'release',true,$2,$3)`, [u, (h + 3) % 24, (h + 5) % 24]);
    const d = await delivery(u, 'release');
    await run();
    const s = await state(d);
    expect(!s.next_attempt_at || Number(s.wait.hours ?? 0) === 0).toBe(true);
  });

  it('POST berhenti langganan mematikan email kategori & membatalkan antrean; GET tidak mengubah apa pun', async () => {
    const app = Fastify();
    await app.register(async (a) => routes(a, { db } as any));
    const u = uuidv7();
    const d = await delivery(u, 'social');
    const other = await delivery(u, 'booking');
    const t = signUnsubscribe(u, 'social');

    const g = await app.inject({ method: 'GET', url: `/v1/notifications/unsubscribe?t=${encodeURIComponent(t)}` });
    expect(g.statusCode).toBe(200);
    expect(g.headers['content-type']).toContain('text/html');
    expect(await q(`SELECT 1 FROM preferences WHERE user_id=$1`, [u])).toHaveLength(0);

    const bad = await app.inject({ method: 'POST', url: `/v1/notifications/unsubscribe?t=${t.slice(0, -2)}xx` });
    expect(bad.statusCode).toBe(400);

    // Tombol di halaman = form urlencoded (tanpa header Authorization).
    const p = await app.inject({ method: 'POST', url: `/v1/notifications/unsubscribe?t=${encodeURIComponent(t)}`, headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, payload: '' });
    expect(p.statusCode).toBe(200);
    expect((await q(`SELECT email FROM preferences WHERE user_id=$1 AND category='social'`, [u]))[0].email).toBe(false);
    expect((await state(d)).status).toBe('SKIPPED');
    expect((await state(other)).status).toBe('PENDING'); // kategori lain tidak tersentuh
    await app.close();
  });
});
