import { describe, expect, it } from 'vitest';
import { ARTIST_NAME_MAX, artistNameError } from './artist-profile';

describe('artistNameError (validasi ubah nama artis)', () => {
  it('nama valid → null (dipangkas lebih dulu)', () => {
    expect(artistNameError('  Nadin Baru ', 'Nadin')).toBeNull();
    expect(artistNameError('AB', 'Nadin')).toBeNull();
    expect(artistNameError('x'.repeat(ARTIST_NAME_MAX), 'Nadin')).toBeNull();
  });

  it('terlalu pendek / kosong setelah dipangkas', () => {
    expect(artistNameError('', 'Nadin')).toBe('short');
    expect(artistNameError('   a  ', 'Nadin')).toBe('short');
  });

  it('terlalu panjang', () => {
    expect(artistNameError('x'.repeat(ARTIST_NAME_MAX + 1), 'Nadin')).toBe('long');
  });

  it('sama dengan nama saat ini (abaikan spasi tepi)', () => {
    expect(artistNameError(' Nadin ', 'Nadin')).toBe('same');
    expect(artistNameError('nadin', 'Nadin')).toBeNull();
  });
});
