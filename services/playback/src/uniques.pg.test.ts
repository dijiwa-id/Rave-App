// Pendengar unik 28 hari (#114) terhadap Postgres ASLI: uniquesJob menghitung dari artist_listener_last (hasil identik dengan
// count(DISTINCT) atas daily_listeners), snapshot base dibawa, dan city-listeners memakai snapshot terbaru ≤ hari ini (LATERAL).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { analyticsRoutes, uniquesJob } from './analytics.js';
import { todayWib } from './util.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('playback uniques-28d (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('uniq', new URL('../migrations/', import.meta.url), (a, c) => analyticsRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE daily_listeners, artist_listener_last, agg_uniques_28d, agg_uniques_dirty, agg_city_daily`));
  const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const run = () => (uniquesJob.run as any)({ db: t.db, log: { info() {}, error() {}, warn() {} } });
  const listen = async (artist: string, user: string, daysAgo: number) => {
    // seperti ingest: daily_listeners (satu per hari) + last_date maksimum
    await t.q(`INSERT INTO daily_listeners (artist_id, date, user_id) VALUES ($1, $3::date - $4::int, $2)`, [artist, user, todayWib(), daysAgo]);
    await t.q(
      `INSERT INTO artist_listener_last (artist_id, user_id, last_date) VALUES ($1,$2,$3::date - $4::int)
       ON CONFLICT (artist_id, user_id) DO UPDATE SET last_date = EXCLUDED.last_date WHERE artist_listener_last.last_date < EXCLUDED.last_date`,
      [artist, user, todayWib(), daysAgo],
    );
  };
  const today = () => t.q(`SELECT artist_id, base, real FROM agg_uniques_28d WHERE date = $1::date ORDER BY artist_id`, [todayWib()]);

  it('real = pendengar unik di jendela 28 hari (sama dengan count DISTINCT daily_listeners); base dibawa; lama dikecualikan', async () => {
    await t.q(`INSERT INTO agg_uniques_28d (artist_id, date, base) VALUES ($1, $2::date - 3, 40)`, [A1, todayWib()]);
    await listen(A1, U(1), 0);
    await listen(A1, U(1), 5); // pendengar sama, hari lain
    await listen(A1, U(2), 27); // batas dalam jendela
    await listen(A1, U(3), 28); // di luar
    await listen(A2, U(1), 1);
    await run(); // rekomputasi penuh (start)
    expect(await today()).toEqual([
      { artist_id: A1, base: 40, real: 2 },
      { artist_id: A2, base: 0, real: 1 },
    ]);
    const [d] = await t.q(`SELECT count(DISTINCT user_id)::int AS n FROM daily_listeners WHERE artist_id = $1 AND date > $2::date - 28`, [A1, todayWib()]);
    expect(d.n).toBe(2);
  });

  it('inkremental: hanya artis dirty dihitung ulang', async () => {
    await run();
    await listen(A1, U(1), 0);
    await listen(A1, U(2), 0);
    await t.q(`INSERT INTO agg_uniques_dirty (artist_id) VALUES ($1)`, [A1]);
    await run();
    expect(await today()).toEqual([{ artist_id: A1, base: 0, real: 2 }]);
    expect(await t.q(`SELECT 1 FROM agg_uniques_dirty`)).toHaveLength(0);
  });

  it('city-listeners: skala ke snapshot terbaru ≤ hari ini; abaikan snapshot masa depan; artis tanpa snapshot → 0', async () => {
    const d = (n: number) => t.q(`SELECT ($1::date - $2::int)::text AS d`, [todayWib(), n]).then((r) => r[0].d);
    await t.q(`INSERT INTO agg_uniques_28d (artist_id, date, base, real) VALUES ($1,$2,10,0),($1,$3,100,0),($1,$4,999,0)`, [A1, await d(9), await d(2), await d(-3)]);
    await t.q(`INSERT INTO agg_city_daily (artist_id, date, city, listeners) VALUES ($1,$3,'Bandung',30),($1,$3,'Jakarta',70),($2,$3,'Bandung',5)`, [A1, A2, await d(1)]);
    const r = await t.get('/internal/analytics/city-listeners?city=bandung');
    expect(r.data).toEqual([
      { artist_id: A1, listeners: 30 }, // 30% × 100
      { artist_id: A2, listeners: 0 },
    ]);
  });

  it('migrasi 011 diulang aman (idempoten); backfill = tanggal terakhir ≤ 35 hari, tidak memundurkan last_date', async () => {
    const sql = readFileSync(new URL('../migrations/011_artist_listener_last.sql', import.meta.url), 'utf8');
    await t.q(`INSERT INTO daily_listeners (artist_id, date, user_id) VALUES ($1, current_date - 3, $2), ($1, current_date - 20, $2), ($1, current_date - 40, $3)`, [A1, U(1), U(2)]);
    await t.q(sql);
    await t.q(sql);
    const r = await t.q(`SELECT user_id, (current_date - last_date)::int AS ago FROM artist_listener_last WHERE artist_id = $1`, [A1]);
    expect(r).toEqual([{ user_id: U(1), ago: 3 }]); // U(2) hanya 40 hari lalu → tak relevan bagi jendela 28 hari
  });

  it('pembersihan > 60 hari tidak membuang pendengar yang masih di jendela 28 hari; hitungan tidak berubah', async () => {
    await listen(A1, U(1), 10);
    await listen(A1, U(2), 27);
    await listen(A1, U(3), 61);
    await listen(A1, U(4), 90);
    vi.resetModules(); // status job (rekomputasi penuh per jam) ada di modul → modul baru = run penuh + pembersihan
    const fresh = await import('./analytics.js');
    await (fresh.uniquesJob.run as any)({ db: t.db, log: { info() {}, error() {}, warn() {} } });
    expect(await t.q(`SELECT user_id FROM artist_listener_last WHERE artist_id = $1 ORDER BY 1`, [A1])).toEqual([{ user_id: U(1) }, { user_id: U(2) }]);
    expect(await today()).toEqual([{ artist_id: A1, base: 0, real: 2 }]);
  });
});
