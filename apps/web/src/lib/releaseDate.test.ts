import { describe, expect, it } from 'vitest';
import { joinMeta, releaseDateLong, releaseYear } from './releaseDate';

describe('releaseDate', () => {
  it('releaseYear: ISO, null, tak valid', () => {
    expect(releaseYear('2024-05-17')).toBe('2024');
    expect(releaseYear('2024-05-17T00:00:00.000Z')).toBe('2024');
    expect(releaseYear(null)).toBe('');
    expect(releaseYear(undefined)).toBe('');
    expect(releaseYear('')).toBe('');
    expect(releaseYear('bukan tanggal')).toBe('');
  });
  it('releaseDateLong: kosong/tak valid → string kosong, bukan "Invalid Date"', () => {
    expect(releaseDateLong(null, 'id-ID')).toBe('');
    expect(releaseDateLong('xx', 'id-ID')).toBe('');
    expect(releaseDateLong('2024-05-17', 'id-ID')).toContain('2024');
  });
  it('joinMeta: lewati bagian kosong', () => {
    expect(joinMeta('2024', 'Nama')).toBe('2024 · Nama');
    expect(joinMeta('', 'Nama')).toBe('Nama');
    expect(joinMeta(undefined, null, false, 'A', 'B')).toBe('A · B');
  });
});
