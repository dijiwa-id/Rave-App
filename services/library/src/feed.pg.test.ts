// Sumber feed playlist (Postgres ASLI, RAVE_PG_TEST_URL): hanya PUBLIC buatan pengguna, berisi lagu, pemilik aktif.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@rave/service-kit';
import { pgTestHarness } from '@rave/service-kit/testing';
import { feedPlaylists, type ProfileLookup } from './feed.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('library: sumber feed playlist (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const ids: Record<string, string> = {};
  const active = uuidv7();
  const frozen = uuidv7();
  const profiles: ProfileLookup = async (want) => new Map(want.filter((w) => w === active).map((w) => [w, { name: 'Raka', avatar_url: '/v1/catalog/media/a.jpg' }]));
  const covers = async (t: string[]) => new Map(t.map((x) => [x, '/v1/catalog/media/cover-lagu.jpg']));
  const pl = async (key: string, o: { owner?: string; vis?: string; editorial?: boolean; tracks?: number; created?: string; cover?: string | null } = {}) => {
    const id = (ids[key] = uuidv7());
    await h.q(
      `INSERT INTO playlists (id, owner_id, owner_name, title, description, cover_url, visibility, is_editorial, created_at) VALUES ($1,$2,'Nama Lama',$3,'deskripsi',$4,$5,$6,$7)`,
      [id, o.owner ?? active, `PL ${key}`, o.cover ?? null, o.vis ?? 'PUBLIC', !!o.editorial, o.created ?? '2026-12-10T00:00:00Z'],
    );
    for (let i = 0; i < (o.tracks ?? 2); i++) await h.q(`INSERT INTO playlist_items (id, playlist_id, track_id, position) VALUES ($1,$2,$3,$4)`, [uuidv7(), id, uuidv7(), i + 1]);
  };
  const run = (limit = 20, before: [string, string] | null = null) => feedPlaylists(h.db, { limit, before }, { profiles, covers });

  beforeAll(async () => {
    h = await pgTestHarness('fd_lib', new URL('../migrations/', import.meta.url), () => {});
    await pl('ok1', { created: '2026-12-10T00:00:00Z', cover: '/v1/catalog/media/sendiri.jpg' });
    await pl('ok2', { created: '2026-12-11T00:00:00Z' });
    await pl('same-a', { created: '2026-12-09T00:00:00.5Z' });
    await pl('same-b', { created: '2026-12-09T00:00:00.5Z' });
    await pl('private', { vis: 'PRIVATE' });
    await pl('collab', { vis: 'COLLAB' });
    await pl('editorial', { owner: 'rave', editorial: true });
    await pl('empty', { tracks: 0 });
    await pl('frozen', { owner: frozen });
  }, 60_000);
  afterAll(() => h?.close());

  it('hanya PUBLIC pengguna berisi lagu dengan pemilik aktif; private/collab/editorial/kosong/akun nonaktif tersaring', async () => {
    const items = await run();
    expect(items.map((i) => i.title).sort()).toEqual(['PL ok1', 'PL ok2', 'PL same-a', 'PL same-b']);
  });
  it('bentuk item: aktor dari iam (bukan owner_name lama), cover sendiri › cover lagu pertama, tanpa data privat', async () => {
    const items = await run();
    const ok2 = items.find((i) => i.title === 'PL ok2')!;
    expect(ok2).toMatchObject({ id: `playlist:${ids.ok2}`, kind: 'playlist', subtitle: 'deskripsi', image_url: '/v1/catalog/media/cover-lagu.jpg',
      actor: { id: active, name: 'Raka', avatar_url: '/v1/catalog/media/a.jpg' }, target: { type: 'playlist', id: ids.ok2 }, meta: { track_count: 2 } });
    expect(items.find((i) => i.title === 'PL ok1')!.image_url).toBe('/v1/catalog/media/sendiri.jpg');
    expect(items[0].title).toBe('PL ok2'); // terbaru dulu
    expect(JSON.stringify(items)).not.toContain('Nama Lama');
  });
  it('keyset stabil: halaman 1-per-1 lengkap tanpa ganda, termasuk waktu dibuat kembar', async () => {
    const seen: string[] = [];
    let before: [string, string] | null = null;
    for (let i = 0; i < 8; i++) {
      const [it] = await run(1, before);
      if (!it) break;
      seen.push(it.title);
      before = [it.occurred_at, it.target.id];
    }
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
  });
  it('pemilik nonaktif banyak: tetap menemukan item aktif di belakangnya (pemindaian bertahap)', async () => {
    await h.q(
      `WITH p AS (INSERT INTO playlists (id, owner_id, owner_name, title, visibility, is_editorial, created_at)
                  SELECT gen_random_uuid(), $1, 'x', 'beku ' || g, 'PUBLIC', false, '2026-12-20T00:00:00Z' FROM generate_series(1,130) g RETURNING id)
       INSERT INTO playlist_items (id, playlist_id, track_id, position) SELECT gen_random_uuid(), id, gen_random_uuid(), 1 FROM p`,
      [frozen],
    );
    const items = await run(3);
    expect(items.map((i) => i.title)).toEqual(['PL ok2', 'PL ok1', 'PL same-b']);
  });
});
