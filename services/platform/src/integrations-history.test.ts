// Riwayat integrasi: filter additive `kind=` & `limit=` (T2 #117) — whitelist kind, batas limit, hanya Super Admin.
import { describe, expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { INTEGRATION_HISTORY_DEFAULT, INTEGRATION_HISTORY_MAX, integrationRoutes, parseIntegrationHistoryQuery } from './integrations.js';

describe('parseIntegrationHistoryQuery', () => {
  it('tanpa parameter → semua kind, limit lama (20)', () => {
    expect(parseIntegrationHistoryQuery({})).toEqual({ kind: null, limit: INTEGRATION_HISTORY_DEFAULT });
    expect(INTEGRATION_HISTORY_DEFAULT).toBe(20);
  });
  it('kind valid diterima; kosong = semua', () => {
    expect(parseIntegrationHistoryQuery({ kind: 'whatsapp' }).kind).toBe('whatsapp');
    expect(parseIntegrationHistoryQuery({ kind: '' }).kind).toBeNull();
  });
  it('kind tak dikenal / bukan string → 400', () => {
    expect(() => parseIntegrationHistoryQuery({ kind: 'nope' })).toThrow(/kind/);
    expect(() => parseIntegrationHistoryQuery({ kind: ['email', 'social'] })).toThrow(/kind/);
    expect(() => parseIntegrationHistoryQuery({ kind: "email' OR 1=1" })).toThrow(/kind/);
  });
  it('limit dibatasi 1..MAX; tak valid → default', () => {
    expect(parseIntegrationHistoryQuery({ limit: '5' }).limit).toBe(5);
    expect(parseIntegrationHistoryQuery({ limit: '99999' }).limit).toBe(INTEGRATION_HISTORY_MAX);
    for (const bad of ['0', '-3', 'abc', ['1', '2'], undefined]) expect(parseIntegrationHistoryQuery({ limit: bad }).limit).toBe(INTEGRATION_HISTORY_DEFAULT);
  });
});

describe('GET /v1/admin/platform/integrations/history', () => {
  async function setup() {
    const calls: unknown[][] = [];
    const f = fakeDb((sql, p) => {
      if (sql.includes('FROM integration_history')) {
        calls.push(p);
        return [{ kind: 'email', provider: 'resend', changed: ['provider'], reason: 'uji', actor_name: 'qa', at: new Date().toISOString() }];
      }
      return undefined;
    });
    const app = await testApp((a) => integrationRoutes(a, { db: f.db } as any));
    return { app, calls };
  }
  it('kind & limit diteruskan sebagai parameter SQL', async () => {
    const { app, calls } = await setup();
    const sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
    const r = await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations/history?kind=email&limit=7', headers: sa });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).data).toHaveLength(1);
    expect(calls[0]).toEqual(['email', 7]);
  });
  it('kind tak dikenal → 400 tanpa menyentuh DB', async () => {
    const { app, calls } = await setup();
    const sa = await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] });
    const r = await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations/history?kind=zzz', headers: sa });
    expect(r.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
  it('bukan Super Admin → 403; tanpa login → 401', async () => {
    const { app } = await setup();
    const admin = await authAs({ sub: '0190a000-0000-7000-8000-000000000002', roles: ['admin'] });
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations/history', headers: admin })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/integrations/history' })).statusCode).toBe(401);
  });
});
