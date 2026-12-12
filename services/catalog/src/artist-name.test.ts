import { describe, expect, it } from 'vitest';
import type { AuthUser } from '@rave/service-kit';
import { normalizeArtistName, renameBlock } from './artist-name.js';

const A = '01900000-0000-7000-8000-000000000201';
const user = (o: Partial<AuthUser['orgs'][number]>, kyc = true): AuthUser => ({
  sub: 'u1',
  roles: ['artist'],
  kyc,
  orgs: [{ id: 'org1', type: 'ARTIST', role: 'OWNER', artistId: A, artist_id: A, direct: true, ...o }],
});

describe('renameBlock — siapa yang boleh mengubah nama artis', () => {
  it('anggota langsung org artis (OWNER/ADMIN/MEMBER) yang lolos KYC: boleh', () => {
    for (const role of ['OWNER', 'ADMIN', 'MEMBER'] as const) expect(renameBlock(user({ role }), A)).toBeNull();
  });
  it('belum KYC: diblokir kyc', () => {
    expect(renameBlock(user({}, false), A)).toBe('kyc');
  });
  it('VIEWER/FINANCE: diblokir role (walau sudah KYC)', () => {
    for (const role of ['VIEWER', 'FINANCE'] as const) expect(renameBlock(user({ role }), A)).toBe('role');
  });
  it('manajer lewat management_artists (direct=false) dan token lama tanpa direct: diblokir role', () => {
    expect(renameBlock(user({ direct: false }), A)).toBe('role');
    expect(renameBlock(user({ direct: undefined }), A)).toBe('role');
  });
  it('org MANAGEMENT yang membawa artistId: diblokir role', () => {
    expect(renameBlock(user({ type: 'MANAGEMENT' }), A)).toBe('role');
  });
  it('anggota artis lain / tanpa login: diblokir role', () => {
    expect(renameBlock(user({ artistId: 'x', artist_id: 'x' }), A)).toBe('role');
    expect(renameBlock(null, A)).toBe('role');
  });
});

describe('normalizeArtistName', () => {
  it('merapikan spasi', () => {
    expect(normalizeArtistName('  Senja   Kolektif ')).toEqual({ ok: true, name: 'Senja Kolektif' });
  });
  it('batas panjang 2–80 karakter (dihitung per code point)', () => {
    expect(normalizeArtistName('A').ok).toBe(false);
    expect(normalizeArtistName('A'.repeat(81)).ok).toBe(false);
    expect(normalizeArtistName('🎸🎸').ok).toBe(true);
    expect(normalizeArtistName('A'.repeat(80)).ok).toBe(true);
  });
  it('menolak karakter tak terlihat (zero-width, bidi) yang bisa dipakai meniru nama lain', () => {
    expect(normalizeArtistName('Sen​ja').ok).toBe(false);
    expect(normalizeArtistName('Senja‮').ok).toBe(false);
    expect(normalizeArtistName('Senja\u0007').ok).toBe(false);
  });
});
