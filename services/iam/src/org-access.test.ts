// Audit akses 2026-12-28: detail org (email anggota) untuk admin butuh izin `users.view`.
import { expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const ORG = '0190a000-0000-7000-8000-0000000000d8';
it.each([['EDITORIAL', 403], ['SUPPORT', 200]])('GET org oleh %s → %s', async (admin_role, want) => {
  const f = fakeDb((sql) => (sql.startsWith('SELECT * FROM orgs') ? [{ id: ORG, type: 'PROMOTOR', name: 'P' }] : []));
  f.db.pool = { query: async (s: string, p: any[]) => ({ rows: await f.db.query(s, p) }) } as any;
  const app = await testApp((a) => routes(a, { db: f.db } as any));
  expect((await app.inject({ method: 'GET', url: `/v1/orgs/${ORG}`, headers: await authAs({ sub: 'x', roles: ['admin'], admin_role }) })).statusCode).toBe(want);
});
