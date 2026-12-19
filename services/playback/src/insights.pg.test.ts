// Dasbor Super Admin (#120): agregat playback terhadap Postgres ASLI.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { insightRoutes } from './insights.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('insights — playback (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('insplay', new URL('../migrations/', import.meta.url), (a, c) => insightRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE qualified_streams, agg_artist_daily, agg_track_daily`));
  const TR1 = '11111111-1111-4111-8111-111111111111';
  const TR2 = '22222222-2222-4222-8222-222222222222';
  const AR1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const AR2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const stream = (user: string, track: string, artist: string, ago: string, suspicious = false) =>
    t.q(`INSERT INTO qualified_streams (session_id, user_id, track_id, artist_id, played_ms, at, suspicious) VALUES (gen_random_uuid(), $1, $2, $3, 40000, now() - $4::interval, $5)`, [user, track, artist, ago, suspicious]);
  const U = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

  // Agregat harian ditulis aggFlushJob (stream tidak mencurigakan saja, hari WIB) — di sini ditulis langsung sebagaimana hasil flush.
  const agg = (artist: string, track: string, daysAgo: number, n: number) =>
    Promise.all([
      t.q(`INSERT INTO agg_artist_daily (artist_id, date, streams) VALUES ($1, (now() AT TIME ZONE 'Asia/Jakarta')::date - $2::int, $3) ON CONFLICT (artist_id, date) DO UPDATE SET streams = agg_artist_daily.streams + $3`, [artist, daysAgo, n]),
      t.q(`INSERT INTO agg_track_daily (artist_id, track_id, date, streams) VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Jakarta')::date - $3::int, $4)`, [artist, track, daysAgo, n]),
    ]);

  it('ringkasan: pendengar unik 30 hari (curang & lama dikecualikan); deret & total dari agregat harian per rentang', async () => {
    await stream(U(1), TR1, AR1, '1 day');
    await stream(U(1), TR1, AR1, '2 days'); // pendengar sama
    await stream(U(2), TR2, AR2, '10 days');
    await stream(U(3), TR2, AR2, '1 day', true); // curang → bukan pendengar
    await stream(U(4), TR2, AR2, '45 days'); // di luar MAU
    await agg(AR1, TR1, 1, 2);
    await agg(AR2, TR2, 10, 1);
    await agg(AR2, TR2, 45, 5);
    const s = await t.get('/internal/insights/summary?range=7d');
    expect(s.listeners_mau).toBe(2);
    expect(s.streams.in_range).toBe(2);
    expect(s.streams.series).toHaveLength(7);
    expect((await t.get('/internal/insights/summary?range=30d')).streams.in_range).toBe(3);
    expect((await t.get('/internal/insights/summary?range=90d')).streams.in_range).toBe(8);
    expect((await t.get('/internal/insights/summary?range=90d')).streams.series).toHaveLength(90);
  });

  it('analitik: lagu & artis teratas berupa id + jumlah (tanpa id pengguna); hanya dalam rentang', async () => {
    await agg(AR1, TR1, 1, 3);
    await agg(AR2, TR2, 2, 1);
    await agg(AR2, TR2, 60, 99); // di luar 30d
    await stream(U(1), TR1, AR1, '1 day');
    const a = await t.get('/internal/insights/analytics?range=30d');
    expect(a.top_tracks).toEqual([{ track_id: TR1, streams: 3 }, { track_id: TR2, streams: 1 }]);
    expect(a.top_artists).toEqual([{ artist_id: AR1, streams: 3 }, { artist_id: AR2, streams: 1 }]);
    expect(JSON.stringify(a)).not.toContain(U(1));
    expect((await t.get('/internal/insights/analytics?range=90d')).top_tracks[0]).toEqual({ track_id: TR2, streams: 100 });
  });
});
