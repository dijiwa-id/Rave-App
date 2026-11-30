// Retensi & agregasi play_events (issue #5) terhadap Postgres ASLI: migrasi 010, CTE hapus+agregat (tepat sekali),
// batas periode royalti tertutup, idempotensi, dan dasar royalti (`/internal/royalty/streams`) tidak berubah.
// Berjalan hanya bila RAVE_PG_TEST_URL diisi — membuat & menghapus schema acak.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentPeriod, periodRange, previousPeriod } from '@rave/domain';
import { migrate, settings, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { asService, testApp } from '@rave/service-kit/testing';
import { analyticsRoutes } from './analytics.js';
import { playEventsRetentionJob, purgePlayEvents, retentionConsumers, retentionCutoff } from './retention.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const H = 3600_000;
const DAY = 24 * H;

function wrap(pool: pg.Pool, schema: string): Db {
  return {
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
  };
}

/** Periode 'YYYY-MM' (WIB) yang memuat waktu t. */
const periodOf = (t: number) => currentPeriod(new Date(t));

describe.skipIf(!PG_URL)('playback retensi play_events (Postgres asli)', () => {
  const schema = `pe_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} } as any;
  const T1 = uuidv7();
  const T2 = uuidv7();
  const EP = uuidv7();
  const U1 = uuidv7();
  const ART = uuidv7();
  const now = Date.now();
  // Periode tertutup ±200 hari lalu: lebih tua dari retensi minimum 90 hari → batas = akhir periode ini.
  const CLOSED = periodOf(now - 200 * DAY);
  const closed = periodRange(CLOSED);
  const OPEN_NEXT = periodOf(closed.to.getTime() + DAY);

  const ev = (receivedAt: Date, type: string, played: number, track: string | null = T1, episode: string | null = null) =>
    db.query(
      `INSERT INTO play_events (session_id, user_id, track_id, episode_id, type, position_ms, played_ms, received_at) VALUES ($1,$2,$3,$4,$5,$6,$6,$7)`,
      [uuidv7(), U1, track, episode, type, played, receivedAt],
    );
  const publish = (closedThrough: string, publishedAt: Date) =>
    db.tx((c) =>
      retentionConsumers()['finance.royalty.period_published']!(
        { id: uuidv7(), topic: 'finance.royalty.period_published', key: closedThrough, occurredAt: publishedAt.toISOString(), producer: 'finance', payload: { period: closedThrough, closedThrough, publishedAt: publishedAt.toISOString() } } as any,
        c,
      ),
    );
  const daily = () =>
    db.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, track_id, episode_id, type, events::int AS events, played_ms::int AS played_ms
         FROM play_events_daily ORDER BY date, type, track_id NULLS LAST`,
    );
  const remaining = async () => (await db.one(`SELECT count(*)::int AS n FROM play_events`))!.n as number;
  const royalty = async (period: string) => {
    const r = periodRange(period);
    return (await app.inject({ method: 'GET', url: `/internal/royalty/streams?from=${r.from.toISOString()}&to=${r.to.toISOString()}`, headers: await asService() })).json();
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    db = wrap(pool, schema);
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    settings.apply({ 'streaming.play_events_retention_days': 90 });
    app = await testApp(async (a) => {
      await analyticsRoutes(a, { db, name: 'playback' } as unknown as ServiceContext);
    });

    // Data contoh berurutan waktu (id bigserial naik bersama received_at, seperti produksi).
    const d1 = new Date(closed.from.getTime() + 2 * DAY + 3 * H); // dalam periode tertutup
    await ev(d1, 'start', 0);
    await ev(new Date(d1.getTime() + 15_000), 'progress', 15_000);
    await ev(new Date(d1.getTime() + 30_000), 'progress', 30_000);
    await ev(new Date(d1.getTime() + 40_000), 'complete', 40_000);
    await ev(new Date(d1.getTime() + 50_000), 'start', 0, T2);
    await ev(new Date(d1.getTime() + 60_000), 'skip', 9_000, T2);
    // 17:30 UTC = 00:30 WIB hari berikutnya → tanggal agregat (WIB) berbeda dari tanggal UTC.
    const d2 = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth(), d1.getUTCDate() + 1, 17, 30));
    await ev(d2, 'start', 0, null, EP);
    await ev(new Date(d2.getTime() + 1000), 'complete', 120_000, null, EP);
    // Banyak baris untuk menguji batch: 23 progress di periode tertutup.
    for (let i = 0; i < 23; i++) await ev(new Date(closed.from.getTime() + 10 * DAY + i * 1000), 'progress', 15_000);
    // Tepat di batas (akhir periode tertutup = awal periode terbuka) → TIDAK dihapus (batas eksklusif).
    await ev(closed.to, 'start', 0);
    // Periode terbuka berikutnya (sudah > 90 hari lalu, tetapi periodenya belum ditutup) → tetap.
    await ev(new Date(closed.to.getTime() + 3 * DAY), 'progress', 15_000);
    // Baru (kemarin) → tetap.
    await ev(new Date(now - DAY), 'start', 0);

    // Dasar royalti periode tertutup: qualified_streams (tidak disentuh retensi).
    for (let i = 0; i < 3; i++)
      await db.query(`INSERT INTO qualified_streams (session_id, user_id, track_id, artist_id, city, played_ms, at, origin, played_at) VALUES ($1,$2,$3,$4,'Bandung',40000,$5,'online',$5)`, [
        uuidv7(),
        U1,
        i === 2 ? T2 : T1,
        ART,
        new Date(d1.getTime() + i * H),
      ]);
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('migrasi 010: tabel agregat, view bulanan, read model periode tertutup', async () => {
    const t = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ('play_events_daily','play_events_monthly','royalty_closed') ORDER BY 1`, [schema]);
    expect(t.map((r) => r.table_name)).toEqual(['play_events_daily', 'play_events_monthly', 'royalty_closed']);
    await expect(db.query(`INSERT INTO royalty_closed (id, closed_through, event_at) VALUES (2, '2026-01', now())`)).rejects.toThrow(/check/i);
  });

  it('belum ada periode tertutup → job tidak menghapus apa pun', async () => {
    const before = await remaining();
    await playEventsRetentionJob.run({ db, log, name: 'playback' } as unknown as ServiceContext);
    expect(await remaining()).toBe(before);
    expect(await daily()).toEqual([]);
  });

  it('periode tertutup lama: baris di periode itu diringkas & dihapus, periode terbuka tetap; dasar royalti tidak berubah', async () => {
    const roy = await royalty(CLOSED);
    expect(roy.rows.reduce((a: number, r: any) => a + r.n, 0)).toBe(3);
    const total = await remaining();
    await publish(CLOSED, new Date(now - 150 * DAY));
    expect(retentionCutoff(new Date(), 90, CLOSED)).toEqual(closed.to);

    // Batch kecil + putaran terbatas: sebagian dulu, jalan berikutnya melanjutkan (tidak menghitung dua kali).
    expect(await purgePlayEvents(db, closed.to, { batch: 5, rounds: 2 })).toBe(10);
    await playEventsRetentionJob.run({ db, log, name: 'playback' } as unknown as ServiceContext);
    expect(await remaining()).toBe(total - 31);

    const left = await db.query(`SELECT type, received_at FROM play_events ORDER BY id`);
    expect(left.map((r) => new Date(r.received_at).getTime())).toEqual([closed.to.getTime(), closed.to.getTime() + 3 * DAY, now - DAY]);

    const wib = (t: Date) => new Date(t.getTime() + 7 * H).toISOString().slice(0, 10);
    const d1 = new Date(closed.from.getTime() + 2 * DAY + 3 * H);
    const d2 = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth(), d1.getUTCDate() + 1, 17, 30));
    const d3 = new Date(closed.from.getTime() + 10 * DAY);
    const exp = [
      { date: wib(d1), track_id: T1, episode_id: null, type: 'complete', events: 1, played_ms: 40_000 },
      { date: wib(d1), track_id: T1, episode_id: null, type: 'progress', events: 2, played_ms: 45_000 },
      { date: wib(d1), track_id: T2, episode_id: null, type: 'skip', events: 1, played_ms: 9_000 },
      { date: wib(d1), track_id: T1, episode_id: null, type: 'start', events: 1, played_ms: 0 },
      { date: wib(d1), track_id: T2, episode_id: null, type: 'start', events: 1, played_ms: 0 },
      { date: wib(d2), track_id: null, episode_id: EP, type: 'complete', events: 1, played_ms: 120_000 },
      { date: wib(d2), track_id: null, episode_id: EP, type: 'start', events: 1, played_ms: 0 },
      { date: wib(d3), track_id: T1, episode_id: null, type: 'progress', events: 23, played_ms: 23 * 15_000 },
    ];
    const sortKey = (r: any) => `${r.date}|${r.type}|${r.track_id ?? r.episode_id}`;
    expect((await daily()).sort((a, b) => sortKey(a).localeCompare(sortKey(b)))).toEqual(exp.sort((a, b) => sortKey(a).localeCompare(sortKey(b))));
    expect(wib(d2)).not.toBe(wib(d1));

    // Agregat bulanan = periode royalti.
    const m = await db.query(`SELECT period, sum(events)::int AS events FROM play_events_monthly GROUP BY 1`);
    expect(m).toEqual([{ period: CLOSED, events: 31 }]);

    // Royalti periode tertutup identik sebelum/sesudah retensi.
    expect(await royalty(CLOSED)).toEqual(roy);
  });

  it('idempoten: jalan ulang & event yang diputar ulang tidak mengubah apa pun', async () => {
    const snap = await daily();
    const n = await remaining();
    await playEventsRetentionJob.run({ db, log, name: 'playback' } as unknown as ServiceContext);
    await publish(CLOSED, new Date(now - 150 * DAY));
    await playEventsRetentionJob.run({ db, log, name: 'playback' } as unknown as ServiceContext);
    expect(await remaining()).toBe(n);
    expect(await daily()).toEqual(snap);
  });

  it('event lama (dead letter diproses ulang) tidak menimpa batas yang lebih baru', async () => {
    const recent = previousPeriod(new Date(now));
    await publish(recent, new Date(now - DAY));
    await publish(OPEN_NEXT, new Date(now - 120 * DAY));
    expect((await db.one(`SELECT closed_through FROM royalty_closed`))!.closed_through).toBe(recent);
  });

  it('periode tertutup baru → batas = now - retensi: periode lama terbuka kini dihapus, data baru tetap', async () => {
    await playEventsRetentionJob.run({ db, log, name: 'playback' } as unknown as ServiceContext);
    const left = await db.query(`SELECT received_at FROM play_events ORDER BY id`);
    expect(left.map((r) => new Date(r.received_at).getTime())).toEqual([now - DAY]);
    const m = await db.query(`SELECT period, sum(events)::int AS events FROM play_events_monthly GROUP BY 1 ORDER BY 1`);
    expect(m).toEqual([{ period: CLOSED, events: 31 }, { period: OPEN_NEXT, events: 2 }]);
  });
});
