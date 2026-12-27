// Audit akses 2026-12-28: baca lintas-pemilik butuh izin peran; paket check-in memakai keanggotaan terkini dari IAM.
import { afterEach, describe, expect, it } from 'vitest';
import { setAuthzSourceForTests } from '@rave/service-kit';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const ID = '0190a000-0000-7000-8000-0000000000d2';
const ORG = '0190a000-0000-7000-8000-0000000000d3';
const org = { id: ORG, type: 'PROMOTOR' as const, role: 'MEMBER' as const };
const staff = (admin_role: string) => ({ sub: '0190a000-0000-7000-8000-0000000000d1', roles: ['admin' as const], admin_role });
const get = async (u: any, url: string) => {
  const f = fakeDb((sql, p) => {
    if (sql.startsWith('SELECT * FROM orders WHERE id')) return [{ id: ID, user_id: 'orang-lain', total: 1 }];
    if (sql.includes('WHERE e.id = $1') && p[0] === ID) return [{ id: ID, org_id: ORG, status: 'PUBLISHED', starts_at: new Date(), ends_at: new Date() }];
    return [];
  });
  f.db.pool = { query: async (s: string, p: any[]) => ({ rows: await f.db.query(s, p) }) } as any;
  const app = await testApp((a) => routes(a, { db: f.db } as any));
  return (await app.inject({ method: 'GET', url, headers: await authAs(u) })).statusCode;
};
afterEach(() => setAuthzSourceForTests(null));

describe('ticketing: akses admin menurut izin', () => {
  it('order orang lain: hanya finance.view', async () => {
    expect(await get(staff('EDITORIAL'), `/v1/ticketing/orders/${ID}`)).toBe(404);
    expect(await get(staff('FINANCE'), `/v1/ticketing/orders/${ID}`)).not.toBe(404);
  });
  it('event & pendapatan org: hanya ticketing.manage', async () => {
    expect(await get(staff('EDITORIAL'), `/v1/ticketing/orgs/${ORG}/events`)).toBe(403);
    expect(await get(staff('OPS'), `/v1/ticketing/orgs/${ORG}/events`)).toBe(200);
  });
});

describe('paket check-in: anggota yang sudah dikeluarkan', () => {
  const member = { sub: '0190a000-0000-7000-8000-0000000000d4', orgs: [org] };
  it.each([['sudah dikeluarkan', [], 403], ['masih anggota', [org], 200]])('%s → %s', async (_n, orgs, want) => {
    setAuthzSourceForTests(async () => ({ kyc: true, suspended: false, orgs: orgs as any }));
    expect(await get(member, `/v1/ticketing/events/${ID}/checkin-pack`)).toBe(want);
  });
});
