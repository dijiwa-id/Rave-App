// /internal/invoices/stats: hanya token service; respons berisi agregat saja (tanpa nama berkas/kunci/isi).
import { describe, expect, it } from 'vitest';
import { asService, authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { invoiceStatsRoutes } from './invoice-store.js';

const mk = async (row: Record<string, unknown>) => {
  const { db } = fakeDb((sql) => (/FROM invoice_documents/.test(sql) ? [row] : undefined));
  return testApp((app) => invoiceStatsRoutes(app, db));
};

describe('GET /internal/invoices/stats', () => {
  it('token service → agregat (driver local, tanpa bucket/prefix)', async () => {
    const app = await mk({ files: 3, bytes: '123456', latest_at: new Date('2026-12-20T10:00:00Z') });
    const r = await app.inject({ method: 'GET', url: '/internal/invoices/stats', headers: await asService() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ driver: 'local', files: 3, bytes: 123456, latest_at: '2026-12-20T10:00:00.000Z', bucket: null, prefix: null });
  });
  it('tanpa invoice → 0 berkas, latest_at null', async () => {
    const app = await mk({ files: 0, bytes: 0, latest_at: null });
    const r = await app.inject({ method: 'GET', url: '/internal/invoices/stats', headers: await asService() });
    expect(r.json()).toMatchObject({ files: 0, bytes: 0, latest_at: null });
  });
  it('tanpa token 401; pengguna biasa/admin 403', async () => {
    const app = await mk({ files: 1, bytes: 1, latest_at: null });
    expect((await app.inject({ method: 'GET', url: '/internal/invoices/stats' })).statusCode).toBe(401);
    for (const roles of [['fan'], ['admin'], ['superadmin']] as const) {
      const r = await app.inject({ method: 'GET', url: '/internal/invoices/stats', headers: await authAs({ sub: '0190a000-0000-7000-8000-000000000009', roles: [...roles] as any }) });
      expect(r.statusCode).toBe(403);
    }
  });
});
