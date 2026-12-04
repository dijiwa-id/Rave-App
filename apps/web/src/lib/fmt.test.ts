import { describe, expect, it } from 'vitest';
import { fmt } from './api';

describe('fmt', () => {
  it('idrShort tidak menampilkan "1.000 rb/jt" di batas pembulatan & menangani negatif', () => {
    const s = (n: number) => fmt.idrShort(n).replace(/\s/g, ' ');
    expect(s(999_600)).toMatch(/^Rp 1 (jt|M)$/);
    expect(s(999_950_000)).toMatch(/^Rp 1 (M|B)$/);
    expect(s(950_000)).toMatch(/^Rp 950 (rb|K)$/);
    expect(s(-5_000)).toMatch(/^Rp -5 (rb|K)$/);
    expect(s(500)).toBe('Rp 500');
  });
  it('date memakai WIB: tanggal UTC malam hari sudah hari berikutnya di WIB', () => {
    expect(fmt.date('2026-12-04T18:00:00Z', { day: 'numeric' })).toBe('5');
  });
});
