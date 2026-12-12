import { describe, expect, it } from 'vitest';
import type { AuthUser, OrgRole } from '@rave/service-kit';
import { assertManageArtist, canManageArtist, partyOf, requireParty, type BookingRow } from './common.js';
import { canSignAs } from './contract-sign.js';

const ART = '11111111-1111-4111-8111-111111111111';
const PROM = '33333333-3333-4333-8333-333333333333';
const ARTORG = '44444444-4444-4444-8444-444444444444';
const b = { artist_id: ART, promotor_org_id: PROM, artist_org_id: ARTORG } as BookingRow;
const mgmt = (role: OrgRole, kyc = true): AuthUser => ({ sub: 'm', roles: [], kyc, orgs: [{ id: 'mg', type: 'MANAGEMENT', role, artistId: ART }] });
const artistOrg = (role: OrgRole, kyc = true): AuthUser => ({ sub: 'a', roles: [], kyc, orgs: [{ id: ARTORG, type: 'ARTIST', role, artistId: ART }] });
const promotor = (role: OrgRole, kyc = true): AuthUser => ({ sub: 'p', roles: [], kyc, orgs: [{ id: PROM, type: 'PROMOTOR', role }] });

describe('booking: matriks peran per pihak (#46)', () => {
  for (const role of ['VIEWER', 'FINANCE'] as OrgRole[]) {
    it(`${role} manajemen/artis: boleh baca, ditolak menulis & menandatangani`, () => {
      for (const u of [mgmt(role), artistOrg(role)]) {
        expect(canManageArtist(u, ART, 'read')).toBe(true);
        expect(canManageArtist(u, ART, 'write')).toBe(false);
        expect(partyOf(u, b)).toBe('management');
        expect(requireParty(u, b, true, 'read')).toBe('management');
        expect(() => requireParty(u, b)).toThrow(/hanya boleh membaca/);
        expect(() => assertManageArtist(u, ART)).toThrow(/hanya boleh membaca/);
        expect(canSignAs(u, b, 'management')).toBe(false);
        expect(canSignAs(u, b, 'artist')).toBe(false);
      }
    });
  }
  for (const role of ['OWNER', 'ADMIN', 'MEMBER'] as OrgRole[]) {
    it(`${role}: menulis; tanda tangan hanya bila kyc`, () => {
      expect(() => assertManageArtist(mgmt(role), ART)).not.toThrow();
      expect(requireParty(mgmt(role), b)).toBe('management');
      expect(canSignAs(mgmt(role, true), b, 'management')).toBe(true);
      expect(canSignAs(mgmt(role, false), b, 'management')).toBe(false);
      expect(canSignAs(artistOrg(role, true), b, 'artist')).toBe(true);
      expect(canSignAs(artistOrg(role, false), b, 'artist')).toBe(false);
      expect(canSignAs(promotor(role, true), b, 'promotor')).toBe(true);
      expect(canSignAs(promotor(role, false), b, 'promotor')).toBe(false);
    });
  }
  it('promotor VIEWER/FINANCE tidak boleh menandatangani', () => {
    expect(canSignAs(promotor('VIEWER'), b, 'promotor')).toBe(false);
    expect(canSignAs(promotor('FINANCE'), b, 'promotor')).toBe(false);
  });
  it('bukan pihak / pihak yang salah / anonim ditolak', () => {
    const stranger: AuthUser = { sub: 's', roles: [], kyc: true, orgs: [] };
    expect(() => requireParty(stranger, b)).toThrow(/Bukan pihak/);
    expect(canSignAs(mgmt('OWNER'), b, 'promotor')).toBe(false);
    expect(canSignAs(null, b, 'management')).toBe(false);
    expect(() => assertManageArtist(null, ART)).toThrow();
  });
  it('service tetap lolos', () => {
    expect(canManageArtist({ sub: 's', roles: ['service'], orgs: [] }, ART, 'write')).toBe(true);
  });
});
