import { describe, expect, it } from 'vitest';
import type { AuthUser, OrgRole } from '@rave/service-kit';
import { canAdminArtist, canManageArtist } from './routes.js';

const ART = '11111111-1111-4111-8111-111111111111';
const u = (role: OrgRole): AuthUser => ({ sub: 'u', roles: [], orgs: [{ id: 'o', type: 'MANAGEMENT', role, artistId: ART }] });

describe('catalog: matriks peran Studio (#46)', () => {
  it('tulis: OWNER/ADMIN/MEMBER saja; baca: semua peran', () => {
    for (const [role, write] of [['OWNER', true], ['ADMIN', true], ['MEMBER', true], ['FINANCE', false], ['VIEWER', false]] as [OrgRole, boolean][]) {
      expect(canManageArtist(u(role), ART)).toBe(write);
      expect(canManageArtist(u(role), ART, 'write')).toBe(write);
      expect(canManageArtist(u(role), ART, 'read')).toBe(true);
    }
  });
  it('canAdminArtist tidak dilonggarkan: hanya OWNER/ADMIN', () => {
    for (const [role, ok] of [['OWNER', true], ['ADMIN', true], ['MEMBER', false], ['FINANCE', false], ['VIEWER', false]] as [OrgRole, boolean][]) expect(canAdminArtist(u(role), ART)).toBe(ok);
  });
  it('artis lain & service', () => {
    expect(canManageArtist(u('OWNER'), '99999999-9999-4999-8999-999999999999')).toBe(false);
    expect(canManageArtist({ sub: 's', roles: ['service'], orgs: [] }, ART)).toBe(true);
  });
});
