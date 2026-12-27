// Audit akses 2026-12-28: analitik artis untuk admin butuh izin `users.view`.
import { expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { analyticsRoutes } from './analytics.js';

const ART = '0190a000-0000-7000-8000-0000000000d5';
it.each([['EDITORIAL', 403], ['SUPPORT', 200]])('ekspor analitik oleh %s → %s', async (admin_role, want) => {
  const app = await testApp((a) => analyticsRoutes(a, { db: fakeDb(() => []).db } as any));
  const r = await app.inject({ method: 'GET', url: `/v1/analytics/artists/${ART}/export.csv`, headers: await authAs({ sub: 'x', roles: ['admin'], admin_role }) });
  expect(r.statusCode).toBe(want);
});
