import { describe, expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { studioRoutes } from './studio.js';

const TRACK = '0190a000-0000-7000-8000-0000000000e1';
const REL = '0190a000-0000-7000-8000-0000000000e2';
const ARTIST = '0190a000-0000-7000-8000-0000000000e3';
const user = (role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'FINANCE' | 'VIEWER') => ({
  sub: '0190a000-0000-7000-8000-0000000000e4',
  roles: ['artist' as const],
  orgs: [{ id: 'o1', type: 'MANAGEMENT' as const, role, artistId: ARTIST }],
});

function setup() {
  const f = fakeDb((sql) => {
    if (sql.startsWith('SELECT t.*, r.status AS release_status')) return [{ id: TRACK, artist_id: ARTIST, release_id: REL, release_status: 'DRAFT' }];
    if (sql.startsWith('SELECT * FROM releases WHERE id')) return [{ id: REL, artist_id: ARTIST, status: 'DRAFT', title: 'R' }];
    if (sql.startsWith('SELECT synced, lines')) return [];
    if (sql.includes('FROM rights_shares')) return [];
    return undefined;
  });
  return f;
}

describe('studio: actionOf per metode HTTP (#46)', () => {
  const writes: [string, string, object][] = [
    ['PUT', `/v1/studio/tracks/${TRACK}/lyrics`, { mode: 'plain', text: 'x' }],
    ['PUT', `/v1/studio/tracks/${TRACK}/splits`, {}],
    ['POST', `/v1/studio/releases/${REL}/submit`, {}],
    ['DELETE', `/v1/studio/tracks/${TRACK}`, {}],
  ];
  for (const role of ['VIEWER', 'FINANCE'] as const) {
    it(`${role}: semua aksi tulis → 403 tanpa menyentuh data; GET → 200`, async () => {
      const f = setup();
      const app = await testApp((a) => studioRoutes(a, { db: f.db } as any));
      const headers = await authAs(user(role));
      for (const [method, url, payload] of writes) {
        const r = await app.inject({ method: method as any, url, headers, payload });
        expect(r.statusCode, `${method} ${url}`).toBe(403);
      }
      expect(f.queries.filter((q) => /^(INSERT|UPDATE|DELETE)/i.test(q))).toEqual([]);
      for (const url of [`/v1/studio/tracks/${TRACK}/lyrics`, `/v1/studio/tracks/${TRACK}/splits`]) {
        const r = await app.inject({ method: 'GET', url, headers });
        expect(r.statusCode, url).toBe(200);
      }
    });
  }
  it('MEMBER lolos pemeriksaan peran (bukan 403) untuk aksi tulis', async () => {
    const f = setup();
    const app = await testApp((a) => studioRoutes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'PUT', url: `/v1/studio/tracks/${TRACK}/splits`, headers: await authAs(user('MEMBER')), payload: {} });
    expect(r.statusCode).toBe(400);
  });
});
