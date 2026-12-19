import { describe, expect, it } from 'vitest';
import { normalizeRoutePath, redactString } from './redact.js';

describe('redactString (dipakai server & web)', () => {
  const mail = () => '[email]';
  it('membuang JWT, Bearer, email, telepon, NIK/angka panjang; UUID utuh', () => {
    const uuid = '3f2b8c1e-5a4d-4c3b-9e2f-123456789012';
    const s = redactString(`user a@b.id hp 081234567890 nik 3201234567890123 Bearer abcdefghijkl jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh id ${uuid}`, mail);
    for (const bad of ['a@b.id', '081234567890', '3201234567890123', 'abcdefghijkl', 'eyJhbGci']) expect(s).not.toContain(bad);
    expect(s).toContain(uuid);
  });
});

describe('normalizeRoutePath', () => {
  it('membuang origin, query, hash', () => {
    expect(normalizeRoutePath('https://rave.example/app/library?token=SECRET#x')).toBe('/app/library');
    expect(normalizeRoutePath('/s/t?x=1')).toBe('/s/t');
  });
  it('id/token → :id, parameter router tetap', () => {
    expect(normalizeRoutePath('/artists/3f2b8c1e-5a4d-4c3b-9e2f-123456789012')).toBe('/artists/:id');
    expect(normalizeRoutePath('/tickets/12345')).toBe('/tickets/:id');
    expect(normalizeRoutePath('/s/t/Ab3dEf6hIj9lMn2pQr5tUv8x')).toBe('/s/t/:id');
    expect(normalizeRoutePath('/artists/:id/albums')).toBe('/artists/:id/albums');
  });
  it('kosong → /, panjang dipotong', () => {
    expect(normalizeRoutePath('')).toBe('/');
    expect(normalizeRoutePath('/' + 'a'.repeat(500)).length).toBeLessThanOrEqual(120);
  });
});
