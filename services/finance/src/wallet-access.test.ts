// Audit akses 2026-12-28: wallet org memakai keanggotaan terkini dari IAM, bukan klaim token yang bisa basi ≤ 15 menit.
import { afterEach, describe, expect, it } from 'vitest';
import { setAuthzSourceForTests } from '@rave/service-kit';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const ME = '0190b000-0000-7000-8000-0000000000d1';
const ORG = '0190b000-0000-7000-8000-0000000000d2';
const org = { id: ORG, type: 'PROMOTOR' as const, role: 'FINANCE' as const };
const wallet = async (u: any, party: string) => {
  const app = await testApp((a) => routes(a, { db: fakeDb(() => []).db } as any));
  return (await app.inject({ method: 'GET', url: `/v1/finance/wallets/${party}`, headers: await authAs(u) })).statusCode;
};
const iam = (orgs: any[]) => setAuthzSourceForTests(async () => ({ kyc: true, suspended: false, orgs }));
afterEach(() => setAuthzSourceForTests(null));

describe('wallet: siapa yang boleh melihat', () => {
  it('anggota aktif boleh, anggota yang sudah dikeluarkan 403 walau token lama', async () => {
    iam([org]);
    expect(await wallet({ sub: ME, orgs: [org] }, ORG)).toBe(200);
    iam([]);
    expect(await wallet({ sub: ME, orgs: [org] }, ORG)).toBe(403);
  });
  it('IAM mati: wallet org 503 (gagal tertutup); wallet sendiri & finance.view tetap jalan', async () => {
    setAuthzSourceForTests(async () => { throw new Error('mati'); });
    expect(await wallet({ sub: ME, orgs: [org] }, ORG)).toBe(503);
    expect(await wallet({ sub: ME }, ME)).toBe(200);
    expect(await wallet({ sub: ME, roles: ['admin'], admin_role: 'FINANCE' }, ORG)).toBe(200);
    expect(await wallet({ sub: ME, roles: ['admin'], admin_role: 'EDITORIAL' }, ORG)).toBe(403);
  });
});
