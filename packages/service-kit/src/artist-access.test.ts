import { describe, expect, it } from 'vitest';
import { assertActForArtist, canActForArtist, managedArtistIds, orgRoleAllows, type AuthUser, type OrgRole } from './auth.js';

const ART = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ROLES: OrgRole[] = ['OWNER', 'ADMIN', 'FINANCE', 'MEMBER', 'VIEWER'];
const user = (role: OrgRole, kyc = true, artistId: string | null = ART, type: 'ARTIST' | 'MANAGEMENT' = 'MANAGEMENT'): AuthUser => ({
  sub: 'u1',
  roles: [],
  orgs: [{ id: 'o1', type, role, artistId }],
  kyc,
});

describe('matriks peran artis (#46)', () => {
  // [peran, read, write, sign (kyc), sign (tanpa kyc)]
  const table: [OrgRole, boolean, boolean, boolean, boolean][] = [
    ['OWNER', true, true, true, false],
    ['ADMIN', true, true, true, false],
    ['MEMBER', true, true, true, false],
    ['FINANCE', true, false, false, false],
    ['VIEWER', true, false, false, false],
  ];
  for (const [role, read, write, signKyc, signNoKyc] of table) {
    it(`${role}: read=${read} write=${write} sign(kyc)=${signKyc} sign(tanpa kyc)=${signNoKyc}`, () => {
      expect(canActForArtist(user(role), ART, 'read')).toBe(read);
      expect(canActForArtist(user(role), ART, 'write')).toBe(write);
      expect(canActForArtist(user(role, true), ART, 'sign')).toBe(signKyc);
      expect(canActForArtist(user(role, false), ART, 'sign')).toBe(signNoKyc);
    });
  }

  it('artis lain / tanpa artistId / anonim ditolak untuk semua aksi', () => {
    for (const a of ['read', 'write', 'sign'] as const) {
      expect(canActForArtist(user('OWNER'), OTHER, a)).toBe(false);
      expect(canActForArtist(user('OWNER', true, null), ART, a)).toBe(false);
      expect(canActForArtist(null, ART, a)).toBe(false);
    }
  });

  it('klaim alias artist_id ikut dikenali', () => {
    const u: AuthUser = { sub: 'u', roles: [], orgs: [{ id: 'o', type: 'ARTIST', role: 'MEMBER', artist_id: ART }], kyc: false };
    expect(canActForArtist(u, ART, 'write')).toBe(true);
  });

  it('managedArtistIds menyaring menurut aksi', () => {
    for (const role of ROLES) {
      expect(managedArtistIds(user(role))).toEqual([ART]);
      expect(managedArtistIds(user(role), 'write')).toEqual(orgRoleAllows(role, 'write') ? [ART] : []);
    }
    expect(managedArtistIds(user('OWNER', false), 'sign')).toEqual([]);
    expect(managedArtistIds(user('OWNER', true), 'sign')).toEqual([ART]);
  });

  it('peran tertinggi di antara beberapa klaim yang menentukan', () => {
    const u: AuthUser = { sub: 'u', roles: [], kyc: true, orgs: [{ id: 'a', type: 'ARTIST', role: 'VIEWER', artistId: ART }, { id: 'b', type: 'MANAGEMENT', role: 'MEMBER', artistId: ART }] };
    expect(canActForArtist(u, ART, 'write')).toBe(true);
  });

  it('assertActForArtist: 403 dengan pesan yang membedakan sebabnya', () => {
    expect(() => assertActForArtist(user('OWNER'), ART, 'write')).not.toThrow();
    expect(() => assertActForArtist(user('VIEWER'), ART, 'write')).toThrow(/hanya boleh membaca/);
    expect(() => assertActForArtist(user('FINANCE'), ART, 'write')).toThrow(/FINANCE/);
    expect(() => assertActForArtist(user('OWNER'), OTHER, 'write')).toThrow(/tidak mengelola artis/);
    expect(() => assertActForArtist(user('MEMBER', false), ART, 'sign')).toThrow(/Verifikasi akun/);
    try {
      assertActForArtist(user('VIEWER'), ART, 'write');
    } catch (e: any) {
      expect(e.status).toBe(403);
    }
  });
});
