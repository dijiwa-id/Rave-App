// Bug-hunt #5: library menerima item playlist/like untuk track_id acak atau lagu DRAFT/REJECTED, dan follow artis
// yang tidak ada. Penulisan kini divalidasi ke katalog (batch, cache hidrasi), katalog gagal → fail closed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '@rave/service-kit';

const catalog = vi.hoisted(() => ({ live: new Set<string>(), artists: new Set<string>(), releases: new Set<string>(), down: false, calls: [] as string[] }));
vi.mock('@rave/service-kit', async (orig) => {
  const m = await orig<typeof import('@rave/service-kit')>();
  return {
    ...m,
    callService: vi.fn(async (_from: string, _to: string, path: string) => {
      catalog.calls.push(path);
      if (catalog.down) throw new m.HttpError(502, 'Bad Gateway', 'catalog tidak terjangkau');
      const ids = (path.split('ids=')[1] ?? '').split(',');
      if (path.startsWith('/v1/catalog/tracks?')) return { data: ids.filter((i) => catalog.live.has(i)).map((id) => ({ id, title: 'T', release: { cover_url: null } })) };
      if (path.startsWith('/v1/catalog/releases?')) return { data: ids.filter((i) => catalog.releases.has(i)).map((id) => ({ id })) };
      if (path.startsWith('/internal/artists/')) {
        const id = path.split('/').pop()!;
        if (!catalog.artists.has(id)) throw new m.HttpError(404, 'Upstream error', 'Artis tidak ditemukan');
        return { id };
      }
      throw new Error(`tak terduga: ${path}`);
    }),
  };
});

import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const USER = '0190a000-0000-7000-8000-000000000101';
const PL = '0190a000-0000-7000-8000-000000000102';
let n = 0;
/** ID unik per tes (cache hidrasi bersifat modul). */
const fresh = () => `0190a000-0000-7000-8000-${String(200000 + ++n).padStart(12, '0')}`;

function store() {
  const likes = new Set<string>();
  const follows = new Set<string>();
  const items: string[] = [];
  const playlist = { id: PL, owner_id: USER, visibility: 'PUBLIC', is_editorial: false, cover_url: null, track_count: 0 };
  const f = fakeDb((sql, p) => {
    if (sql.startsWith('SELECT 1 FROM likes')) return likes.has(p[1]) ? [{}] : [];
    if (sql.startsWith('INSERT INTO likes')) return likes.has(p[1]) ? [] : (likes.add(p[1]), [{}]);
    if (sql.startsWith('SELECT 1 FROM follows')) return follows.has(p[1]) ? [{}] : [];
    if (sql.startsWith('INSERT INTO follows')) return follows.has(p[1]) ? [] : (follows.add(p[1]), [{}]);
    if (sql.startsWith('SELECT 1 FROM saved_releases')) return [];
    if (sql.startsWith('INSERT INTO saved_releases')) return [];
    if (sql.includes('FROM playlists p WHERE p.id = $1')) return p[0] === PL ? [playlist] : [];
    if (sql.startsWith('SELECT * FROM playlists WHERE id = $1 FOR UPDATE')) return p[0] === PL ? [playlist] : [];
    if (sql.startsWith('SELECT count(*)::int AS n, coalesce(max(position)')) return [{ n: items.length, maxpos: items.length }];
    if (sql.startsWith('INSERT INTO playlist_items')) return items.push(p[2]), [{ id: p[0], added_at: new Date() }];
    if (sql.startsWith('UPDATE playlists SET updated_at')) return [];
    return undefined;
  });
  return { ...f, likes, follows, items };
}

describe('library: validasi katalog saat menulis', () => {
  let s: ReturnType<typeof store>;
  const app = () => testApp((a) => routes(a, { db: s.db, log: { warn() {} } } as any));
  const h = () => authAs({ sub: USER });
  beforeEach(() => {
    s = store();
    catalog.down = false;
    catalog.calls.length = 0;
  });

  it('like lagu tayang → 200 + event; like ulang tidak memanggil katalog', async () => {
    const t = fresh();
    catalog.live.add(t);
    const a = await app();
    expect((await a.inject({ method: 'PUT', url: `/v1/library/likes/${t}`, headers: await h() })).statusCode).toBe(200);
    expect(s.events.map((e) => e.topic)).toEqual(['library.track.liked']);
    const before = catalog.calls.length;
    expect((await a.inject({ method: 'PUT', url: `/v1/library/likes/${t}`, headers: await h() })).statusCode).toBe(200);
    expect(catalog.calls.length).toBe(before);
    expect(s.events).toHaveLength(1);
  });

  it('like track_id acak / lagu DRAFT (tidak tayang) → 404, tidak tersimpan', async () => {
    const a = await app();
    const r = await a.inject({ method: 'PUT', url: `/v1/library/likes/${fresh()}`, headers: await h() });
    expect(r.statusCode).toBe(404);
    expect(s.likes.size).toBe(0);
    expect(s.events).toHaveLength(0);
  });

  it('katalog tak terjangkau → 502 (fail closed), tidak tersimpan', async () => {
    catalog.down = true;
    const a = await app();
    const r = await a.inject({ method: 'PUT', url: `/v1/library/likes/${fresh()}`, headers: await h() });
    expect(r.statusCode).toBe(502);
    expect(s.likes.size).toBe(0);
  });

  it('tambah item playlist: lagu tayang → 201; tidak tayang → 422', async () => {
    const ok = fresh();
    catalog.live.add(ok);
    const a = await app();
    expect((await a.inject({ method: 'POST', url: `/v1/library/playlists/${PL}/items`, headers: await h(), payload: { track_id: ok } })).statusCode).toBe(201);
    const bad = await a.inject({ method: 'POST', url: `/v1/library/playlists/${PL}/items`, headers: await h(), payload: { track_id: fresh() } });
    expect(bad.statusCode).toBe(422);
    expect(s.items).toEqual([ok]);
  });

  it('tambah item ke playlist orang lain → 403 tanpa memanggil katalog', async () => {
    const a = await app();
    const r = await a.inject({ method: 'POST', url: `/v1/library/playlists/${PL}/items`, headers: await authAs({ sub: fresh() }), payload: { track_id: fresh() } });
    expect(r.statusCode).toBe(403);
    expect(catalog.calls).toHaveLength(0);
  });

  it('follow artis ada → 200 + event; artis tak ada → 404', async () => {
    const art = fresh();
    catalog.artists.add(art);
    const a = await app();
    expect((await a.inject({ method: 'PUT', url: `/v1/library/follows/${art}`, headers: await h() })).statusCode).toBe(200);
    expect(s.events.map((e) => e.topic)).toEqual(['library.artist.followed']);
    const r = await a.inject({ method: 'PUT', url: `/v1/library/follows/${fresh()}`, headers: await h() });
    expect(r.statusCode).toBe(404);
    expect(s.follows.size).toBe(1);
  });

  it('simpan rilis tidak tayang → 404', async () => {
    const a = await app();
    const r = await a.inject({ method: 'PUT', url: `/v1/library/releases/${fresh()}`, headers: await h() });
    expect(r.statusCode).toBe(404);
    expect(s.queries.some((q) => q.startsWith('INSERT INTO saved_releases'))).toBe(false);
  });

  it('tanpa token → 401', async () => {
    const a = await app();
    expect((await a.inject({ method: 'PUT', url: `/v1/library/likes/${fresh()}` })).statusCode).toBe(401);
  });

  it('HttpError tetap diekspor (sanity mock)', () => expect(new HttpError(404, 'x').status).toBe(404));
});
