// #69: notifikasi dirender sesuai bahasa pembaca (Postgres ASLI, RAVE_PG_TEST_URL).
import pg from 'pg';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate, uuidv7, type Db } from '@rave/service-kit';

const sent: { to: string; subject: string; text?: string; html?: string }[] = [];
vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  sendEmail: vi.fn(async (m: any) => {
    sent.push(m);
    return { provider: 'log', id: 'x' };
  }),
}));

import { consumers } from './consumers.js';
import { deliveryJob } from './delivery.js';
import { fanoutJob, notifyFollowers } from './notify.js';
import { routes } from './routes.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const log = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };

describe.skipIf(!PG_URL)('notification: render per bahasa (Postgres asli)', () => {
  const schema = `nr_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;

  const appFor = async (user: string) => {
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as any).user = { sub: user, roles: ['fan'] };
    });
    await app.register(async (a) => routes(a, { db } as any));
    return app;
  };
  const list = async (app: any, lang?: string) =>
    (await app.inject({ method: 'GET', url: '/v1/notifications', headers: lang ? { 'accept-language': lang } : {} })).json().data as { title: string; body: string }[];

  vi.setConfig({ testTimeout: 30_000 }); // query pertama memuat route + Fastify (±4,5 dtk dingin; flaky di batas 5 dtk saat mesin sibuk)
  beforeAll(async () => {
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
  beforeEach(() => {
    sent.length = 0;
  });

  it('GET: accept-language en → EN; tanpa header → ID; baris lama (template NULL) → title/body tersimpan', async () => {
    const u = uuidv7();
    const c = consumers({ log } as any)['ticketing.order.paid']!;
    await db.tx((tx: any) => c({ id: uuidv7(), topic: 'ticketing.order.paid', key: 'o', payload: { userId: u, quantity: 2, amount: 350000 } } as any, tx));
    await q(`INSERT INTO notifications (id, user_id, category, title, body, created_at) VALUES ($1,$2,'system','Judul lama','Isi lama', now() - interval '1 day')`, [uuidv7(), u]);
    const app = await appFor(u);

    const en = await list(app, 'en-US,en;q=0.9');
    expect(en[0].title).toBe('Your tickets are ready');
    expect(en[0].body).toBe('2 tickets (Rp 350,000) ready to show at the entrance.');
    const id = await list(app);
    expect(id[0].title).toBe('Tiket kamu sudah terbit');
    expect(id[0].body).toBe('2 tiket (Rp 350.000) siap ditunjukkan di pintu masuk.');
    // kolom internal tidak bocor ke respons
    expect(Object.keys((await app.inject({ method: 'GET', url: '/v1/notifications' })).json().data[0])).not.toContain('template');
    // baris lama tetap apa adanya di kedua bahasa
    for (const l of ['en', 'id']) expect((await list(app, l))[1]).toMatchObject({ title: 'Judul lama', body: 'Isi lama' });
    await app.close();
  });

  it('fan-out pengikut membawa template + params ke tiap notifikasi', async () => {
    const artist = uuidv7();
    const f1 = uuidv7();
    const f2 = uuidv7();
    await q(`INSERT INTO artist_followers VALUES ($1,$2),($1,$3)`, [artist, f1, f2]);
    const src = uuidv7();
    await db.tx((tx: any) => notifyFollowers(tx, { artistIds: [artist] }, src, { category: 'release', template: 'release.published', params: { title: 'Senja' }, link: '/app/album/x' }));
    const job = (await q(`SELECT template, params, title FROM fanout_jobs WHERE source_event_id=$1`, [src]))[0];
    expect(job).toMatchObject({ template: 'release.published', params: { title: 'Senja' }, title: 'Rilis baru' });
    await fanoutJob.run({ db, log } as any);
    const rows = await q(`SELECT template, params, title FROM notifications WHERE source_event_id=$1`, [src]);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ template: 'release.published', params: { title: 'Senja' }, title: 'Rilis baru' });
    const app = await appFor(f1);
    expect((await list(app, 'en'))[0]).toEqual(expect.objectContaining({ title: 'New release', body: 'Senja is now available to listen.' }));
    await app.close();
  });

  it('delivery: contact.locale=en → subjek & isi email EN; id/baris lama → tersimpan/ID', async () => {
    const mk = async (u: string, template: string | null, params: unknown) => {
      const n = uuidv7();
      await q(`INSERT INTO notifications (id, user_id, category, title, body, template, params) VALUES ($1,$2,'payment','Pembayaran berhasil','Teks ID tersimpan',$3,$4::jsonb)`, [
        n, u, template, params == null ? null : JSON.stringify(params),
      ]);
      await q(`INSERT INTO deliveries (notification_id, channel) VALUES ($1,'email')`, [n]);
    };
    const uEn = uuidv7();
    const uId = uuidv7();
    const uOld = uuidv7();
    await mk(uEn, 'payment.received', { amount: 7500000 });
    await mk(uId, 'payment.received', { amount: 7500000 });
    await mk(uOld, null, null);
    const loc: Record<string, string> = { [uEn]: 'en', [uId]: 'id', [uOld]: 'en' };
    vi.stubGlobal('fetch', async (url: string) => {
      const uid = /users\/([^/]+)\/contact/.exec(String(url))![1];
      return new Response(JSON.stringify({ email: `${uid}@x.id`, phone: null, suspended: false, locale: loc[uid] }), { status: 200 });
    });
    await deliveryJob.run({ db, log } as any);
    const by = (u: string) => sent.find((m) => m.to.startsWith(u))!;
    expect(by(uEn).subject).toBe('Payment successful');
    expect(by(uEn).html).toContain('Rp 7,500,000');
    expect(by(uId).subject).toBe('Pembayaran berhasil');
    expect(by(uId).html).toContain('Rp 7.500.000');
    expect(by(uOld).subject).toBe('Pembayaran berhasil'); // template NULL → teks tersimpan
    vi.unstubAllGlobals();
  });
});
