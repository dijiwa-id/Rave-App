// Audit akses 2026-12-28: admin membaca booking orang lain hanya dengan izin `dispute.resolve`, bukan sekadar peran `admin`.
import { describe, expect, it } from 'vitest';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { partyOf, type BookingRow } from './common.js';
import { bookingRoutes } from './routes-bookings.js';

const b = { id: 'b', artist_id: 'a', promotor_org_id: 'p' } as unknown as BookingRow;
const staff = (admin_role: string) => ({ sub: '0190a000-0000-7000-8000-0000000000d1', roles: ['admin' as const], orgs: [], admin_role });

describe('booking: baca lintas-pihak oleh admin', () => {
  it.each(['EDITORIAL', 'CONTENT_QC', 'SUPPORT', 'FINANCE'])('%s bukan pihak', (r) => expect(partyOf(staff(r), b)).toBeNull());
  it.each(['OPS', 'LEGAL', 'SUPER_ADMIN'])('%s boleh (penengah sengketa)', (r) => expect(partyOf(staff(r), b)).toBe('admin'));
  it('token service tetap lolos', () => expect(partyOf({ sub: 'svc:x', roles: ['service'], orgs: [] }, b)).toBe('admin'));

  it.each([['EDITORIAL', true], ['LEGAL', false]])('daftar booking %s dibatasi ke miliknya: %s', async (role, limited) => {
    const f = fakeDb(() => []);
    const app = await testApp((a) => bookingRoutes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'GET', url: '/v1/booking/bookings', headers: await authAs(staff(role as string)) });
    expect(r.statusCode).toBe(200);
    expect(f.queries.some((q) => q.includes('b.promotor_org_id = ANY('))).toBe(limited);
  });
});
