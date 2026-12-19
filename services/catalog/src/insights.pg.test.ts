// Dasbor Super Admin (#120): agregat catalog — `entities` hanya menyingkap entitas PUBLIK (rilis LIVE).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { insightRoutes } from './insights.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('insights — catalog (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('inscat', new URL('../migrations/', import.meta.url), (a, c) => insightRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE artists CASCADE`));

  async function artist(name: string, releases: { status: string; genre: string; title: string; publishedAgo?: string }[]) {
    const [a] = await t.q(`INSERT INTO artists (id, slug, name) VALUES (gen_random_uuid(), 's-' || md5(random()::text), $1) RETURNING id`, [name]);
    const tracks: string[] = [];
    for (const r of releases) {
      const [rel] = await t.q(
        `INSERT INTO releases (id, artist_id, title, type, status, release_date, genre, published_at) VALUES (gen_random_uuid(), $1, $2, 'SINGLE', $3::text, current_date, $4, CASE WHEN $3::text = 'LIVE' THEN now() - $5::interval END) RETURNING id`,
        [a.id, r.title, r.status, r.genre, r.publishedAgo ?? '1 day'],
      );
      const [tr] = await t.q(`INSERT INTO tracks (id, release_id, artist_id, title) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [rel.id, a.id, r.title]);
      tracks.push(tr.id);
    }
    return { id: a.id as string, tracks };
  }

  it('ringkasan: artis, lagu LIVE, rilis baru dalam rentang, antrean QC', async () => {
    await artist('A', [{ status: 'LIVE', genre: 'Indie', title: 'l1' }, { status: 'LIVE', genre: 'Rock', title: 'l2', publishedAgo: '50 days' }, { status: 'IN_REVIEW', genre: 'Rock', title: 'r1' }]);
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s).toEqual({ artists: 1, tracks_live: 2, releases_new_in_range: 1, queues: { releases_in_review: 1 } });
    expect((await t.get('/internal/insights/summary?range=90d')).releases_new_in_range).toBe(2);
  });

  it('entities: hanya rilis LIVE; draf/ditinjau/diturunkan tidak bocor', async () => {
    const a = await artist('Band Publik', [{ status: 'LIVE', genre: 'Indie', title: 'Lagu Publik' }]);
    const b = await artist('Band Rahasia', [{ status: 'DRAFT', genre: 'Rock', title: 'Lagu Draf' }, { status: 'TAKEN_DOWN', genre: 'Rock', title: 'Lagu Turun' }]);
    const url = `/internal/insights/entities?tracks=${[...a.tracks, ...b.tracks].join(',')}&artists=${a.id},${b.id}`;
    const e = await t.get(url);
    expect(e.tracks).toEqual([{ id: a.tracks[0], title: 'Lagu Publik', artist_name: 'Band Publik', genre: 'Indie' }]);
    expect(e.artists).toEqual([{ id: a.id, name: 'Band Publik' }]);
    expect(JSON.stringify(e)).not.toMatch(/Rahasia|Draf|Turun/);
  });

  it('entities: id tak valid → 4xx; kosong → daftar kosong; >100 id ditolak', async () => {
    const bad = await t.app.inject({ method: 'GET', url: '/internal/insights/entities?tracks=bukan-uuid', headers: { authorization: (await (await import('@rave/service-kit/testing')).asService()).authorization! } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(await t.get('/internal/insights/entities')).toEqual({ tracks: [], artists: [] });
    const many = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    const r = await t.app.inject({ method: 'GET', url: `/internal/insights/entities?tracks=${many}`, headers: { authorization: (await (await import('@rave/service-kit/testing')).asService()).authorization! } });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
  });
});
