// Audit akses 2026-12-28: playlist privat hanya untuk pemiliknya, termasuk terhadap admin.
import { expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const PL = '0190a000-0000-7000-8000-0000000000d6';
const OWNER = '0190a000-0000-7000-8000-0000000000d7';
it.each([['pemilik', { sub: OWNER }, 200], ['pengguna lain', { sub: 'x' }, 404], ['Super Admin', { sub: 'y', roles: ['admin', 'superadmin'], admin_role: 'SUPER_ADMIN' }, 404]])('%s → %s', async (_n, u, want) => {
  const f = fakeDb((sql) => (sql.includes('FROM playlists p WHERE p.id') ? [{ id: PL, owner_id: OWNER, visibility: 'PRIVATE', title: 'R', track_count: 0 }] : []));
  const app = await testApp((a) => routes(a, { db: f.db, log: console } as any));
  expect((await app.inject({ method: 'GET', url: `/v1/library/playlists/${PL}`, headers: await authAs(u as any) })).statusCode).toBe(want);
});
