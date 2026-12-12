import { describe, expect, it } from 'vitest';
import { authAs, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const EVT = '0190a000-0000-7000-8000-0000000000f1';
const ART = '0190a000-0000-7000-8000-0000000000f2';
const u = (role: string) => ({ sub: '0190a000-0000-7000-8000-0000000000f3', roles: ['artist' as const], orgs: [{ id: 'o', type: 'MANAGEMENT' as const, role: role as any, artistId: ART }] });
const denyDb = { schema: 't', query: async () => { throw new Error('db tidak boleh disentuh'); }, one: async () => { throw new Error('db tidak boleh disentuh'); }, tx: async () => { throw new Error('db tidak boleh disentuh'); } };

describe('ticketing: persetujuan line-up menurut peran (#46)', () => {
  for (const role of ['VIEWER', 'FINANCE'])
    for (const action of ['approve', 'decline'])
      it(`${role} ${action} → 403`, async () => {
        const app = await testApp((a) => routes(a, { db: denyDb } as any));
        const r = await app.inject({ method: 'POST', url: `/v1/ticketing/events/${EVT}/lineup/${ART}/${action}`, headers: await authAs(u(role)), payload: {} });
        expect(r.statusCode).toBe(403);
      });
});
