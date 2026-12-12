import { describe, expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { bookingRoutes } from './routes-bookings.js';
import { assertActForPromotor, partyOf, requireParty, type BookingRow } from './common.js';

const ART = '0190a000-0000-7000-8000-0000000000a1';
const PROM = '0190a000-0000-7000-8000-0000000000a2';
const BK = '0190a000-0000-7000-8000-0000000000a3';
const b = { id: BK, artist_id: ART, promotor_org_id: PROM, artist_org_id: null, status: 'NEGOTIATING' } as unknown as BookingRow;
const prom = (role: string, extra: any = {}) => ({ sub: '0190a000-0000-7000-8000-0000000000a4', roles: ['promotor' as const], kyc: true, orgs: [{ id: PROM, type: 'PROMOTOR' as const, role: role as any }], ...extra });

const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.status ?? e.statusCode;
  }
  return 'ok';
};

describe('booking sisi promotor menurut peran (#46)', () => {
  it('partyOf/requireParty: VIEWER & FINANCE baca saja, tidak jatuh ke management/admin', () => {
    for (const role of ['VIEWER', 'FINANCE']) {
      // klaim lain yang memberi akses artis & admin tidak boleh membuka jalur tulis
      const u = prom(role, { roles: ['admin'], orgs: [...prom(role).orgs, { id: 'm', type: 'MANAGEMENT', role: 'OWNER', artistId: ART }] });
      expect(partyOf(u as any, b, 'read')).toBe('promotor');
      expect(partyOf(u as any, b, 'write')).toBeNull();
      expect(status(() => requireParty(u as any, b))).toBe(403);
      expect(status(() => requireParty(u as any, b, true, 'read'))).toBe('ok');
      expect(status(() => assertActForPromotor(u as any, PROM, 'write'))).toBe(403);
    }
  });
  it('OWNER/ADMIN/MEMBER menulis', () => {
    for (const role of ['OWNER', 'ADMIN', 'MEMBER']) expect(requireParty(prom(role) as any, b)).toBe('promotor');
  });

  const body = { artist_id: ART, promotor_org_id: PROM, event_name: 'Pensi Uji', event_date: '2099-01-01', start_time: '19:00', duration_min: 60, city: 'Jakarta', venue: 'Aula', capacity: 500, category: 'FESTIVAL', format: 'FULL_BAND', budget: 5_000_000 };
  for (const role of ['VIEWER', 'FINANCE'])
    it(`${role} promotor: inquiry/offer/accept/decline/cancel/messages/ratings/disputes → 403`, async () => {
      const f = fakeDb((sql) => {
        if (sql.includes('FROM bookings') ) return [{ ...b }];
        return [];
      });
      const app = await testApp((a) => bookingRoutes(a, { db: f.db } as any));
      const headers = { ...(await authAs(prom(role) as any)), 'idempotency-key': 'k-46-roles' };
      const calls: [string, string, object][] = [
        ['POST', '/v1/booking/inquiries', body],
        ['POST', `/v1/booking/bookings/${BK}/offers`, { fee: 1_000_000 }],
        ['POST', `/v1/booking/bookings/${BK}/accept`, {}],
        ['POST', `/v1/booking/bookings/${BK}/decline`, { reason: 'alasan uji yang cukup panjang' }],
        ['POST', `/v1/booking/bookings/${BK}/cancel`, { reason: 'alasan uji yang cukup panjang' }],
        ['POST', `/v1/booking/bookings/${BK}/messages`, { body: 'halo' }],
        ['POST', `/v1/booking/bookings/${BK}/ratings`, { scores: { a: 5 } }],
        ['POST', `/v1/booking/bookings/${BK}/disputes`, { reason: 'alasan uji yang cukup panjang' }],
      ];
      for (const [method, url, payload] of calls) {
        const r = await app.inject({ method: method as any, url, headers, payload });
        expect(r.statusCode, `${method} ${url}`).toBe(403);
      }
      expect(f.queries.filter((q) => /^(INSERT|UPDATE|DELETE)/i.test(q))).toEqual([]);
    });
});
