// #75: membayar tagihan atas nama org mengikuti matriks peran (ORG_PAY_ROLES) — VIEWER hanya melihat.
import { describe, expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const ORG = '0190b000-0000-7000-8000-0000000000a1';
const INV = '0190b000-0000-7000-8000-0000000000a2';
const user = (role: string) => ({ sub: '0190b000-0000-7000-8000-0000000000a3', roles: ['promotor' as const], orgs: [{ id: ORG, type: 'PROMOTOR' as const, role, artistId: null }] });

function setup() {
  return fakeDb((sql) => {
    if (sql.startsWith('SELECT * FROM invoices WHERE id=$1'))
      return [{ id: INV, payer_user_id: '0190b000-0000-7000-8000-0000000000ff', payer_org_id: ORG, status: 'PAID', amount: 1000, purpose: 'DP' }];
    return undefined;
  });
}
const call = async (u: any, path: string) => {
  const f = setup();
  const app = await testApp((a) => routes(a, { db: f.db } as any));
  return app.inject({ method: 'POST', url: `/v1/finance/invoices/${INV}${path}`, headers: await authAs(u), payload: {} });
};

describe('pembayaran tagihan org menurut peran (#75)', () => {
  // simulate-pay memakai canPayInvoice yang sama (di dalam idempotent(), tidak bisa diuji dengan fakeDb).
  it('VIEWER → 403 saat checkout, dengan pesan peran', async () => {
    const r = await call(user('VIEWER'), '/checkout');
    expect(r.statusCode).toBe(403);
    expect(r.json().detail).toMatch(/VIEWER/);
  });

  it('VIEWER tetap boleh sinkron status tagihan (baca)', async () => {
    const r = await call(user('VIEWER'), '/sync');
    expect(r.statusCode).not.toBe(403);
  });

  it.each(['OWNER', 'ADMIN', 'MEMBER', 'FINANCE'])('%s lolos pemeriksaan peran (bukan 403)', async (role) => {
    const r = await call(user(role), '/checkout');
    expect(r.statusCode).not.toBe(403);
  });

  it('bukan anggota org → 403 "Bukan pembayar"', async () => {
    const r = await call({ ...user('OWNER'), orgs: [] }, '/checkout');
    expect(r.statusCode).toBe(403);
    expect(r.json().detail).toMatch(/Bukan pembayar/);
  });
});
