import { describe, expect, it } from 'vitest';
import { isGoogleMapsUrl, isoToWib, mapServerErrors, mapsLink, normPath, posterDimsCheck, posterFileIssue, validateEvent, wibToIso, type EventDraft, type TicketDraft } from './eventForm';

describe('waktu WIB', () => {
  it('19:00 WIB = 12:00 UTC, apa pun zona browser', () => {
    expect(wibToIso('2026-12-20T19:00')).toBe('2026-12-20T12:00:00.000Z');
    expect(wibToIso('2026-12-20T00:30')).toBe('2026-12-19T17:30:00.000Z');
  });
  it('bolak-balik konsisten', () => {
    expect(isoToWib('2026-12-20T12:00:00.000Z')).toBe('2026-12-20T19:00');
    expect(isoToWib(wibToIso('2026-03-01T23:45'))).toBe('2026-03-01T23:45');
  });
  it('input tak valid', () => {
    expect(wibToIso('')).toBeUndefined();
    expect(wibToIso('2026-13-40T99:00')).toBeUndefined();
    expect(isoToWib(null)).toBe('');
  });
});

describe('Google Maps', () => {
  it.each([
    'https://www.google.com/maps/place/Gedung+Sate',
    'https://google.com/maps?q=a',
    'https://maps.google.com/?q=a',
    'https://maps.app.goo.gl/abc123',
    'https://goo.gl/maps/xyz',
  ])('terima %s', (u) => expect(isGoogleMapsUrl(u)).toBe(true));
  it.each(['http://www.google.com/maps/x', 'https://google.com/search?q=maps', 'https://evil.com/maps', 'https://google.com.evil.com/maps', 'https://maps.app.goo.gl/', 'abc', 'https://u:p@maps.google.com/', 'https://www.google.com:8443/maps'])('tolak %s', (u) => expect(isGoogleMapsUrl(u)).toBe(false));
  it('mapsLink: pakai maps_url, fallback pencarian', () => {
    expect(mapsLink({ maps_url: 'https://maps.app.goo.gl/abc', venue_name: 'X', city: 'Y' })).toBe('https://maps.app.goo.gl/abc');
    expect(mapsLink({ maps_url: null, venue_name: 'Gedung Sate', city: 'Bandung' })).toBe('https://www.google.com/maps/search/?api=1&query=Gedung%20Sate%2C%20Bandung');
    expect(mapsLink({ maps_url: 'javascript:1', venue_name: 'A', city: 'B' })).toContain('query=A%2C%20B');
  });
});

describe('poster', () => {
  it('berkas', () => {
    expect(posterFileIssue({ name: 'a.png', size: 1000 })).toBeNull();
    expect(posterFileIssue({ name: 'a.gif', size: 1000 })).toBe('type');
    expect(posterFileIssue({ name: 'a.jpg', size: 9 * 1024 * 1024 })).toBe('size');
    expect(posterFileIssue({ name: 'a.jpg', size: 0 })).toBe('empty');
  });
  it('dimensi', () => {
    expect(posterDimsCheck(1000, 1000)).toEqual({ tooSmall: false, notSquare: false });
    expect(posterDimsCheck(1000, 1010).notSquare).toBe(false);
    expect(posterDimsCheck(1600, 900)).toEqual({ tooSmall: false, notSquare: true });
    expect(posterDimsCheck(500, 500).tooSmall).toBe(true);
  });
});

const base: EventDraft = { title: 'Pensi', city: 'Bandung', venue_name: 'Aula', venue_address: 'Jl. A', maps_url: '', starts_at: '2026-12-20T19:00', ends_at: '2026-12-20T23:00', poster_url: '', artist_ids: ['a'] };
const tt: TicketDraft = { name: 'Reguler', price: 72_500, quota: 100, max_per_account: 20, sale_starts_at: '', sale_ends_at: '', presale: false };
const opt = { requireAddress: true, requireArtist: true };

describe('validateEvent', () => {
  it('valid: harga 72.500 & maks 20 per akun', () => expect(validateEvent(base, [tt], opt)).toEqual({}));
  it('selesai harus setelah mulai', () => expect(validateEvent({ ...base, ends_at: '2026-12-20T19:00' }, [], opt).ends_at).toBe('endAfterStart'));
  it('kuota & maks/akun & harga', () => {
    const e = validateEvent(base, [{ ...tt, quota: 0, max_per_account: 21, price: 10.5 }], opt);
    expect(e['ticket_types.0.quota']).toBe('quotaMin');
    expect(e['ticket_types.0.max_per_account']).toBe('maxPerAccount');
    expect(e['ticket_types.0.price']).toBe('priceInvalid');
  });
  it('jendela penjualan', () => {
    expect(validateEvent(base, [{ ...tt, sale_ends_at: '2026-12-20T19:01' }], opt)['ticket_types.0.sale_ends_at']).toBe('saleEndsBeforeEvent');
    expect(validateEvent(base, [{ ...tt, sale_ends_at: '2026-12-20T19:00' }], opt)['ticket_types.0.sale_ends_at']).toBeUndefined();
    expect(validateEvent(base, [{ ...tt, sale_starts_at: '2026-12-10T10:00', sale_ends_at: '2026-12-10T09:00' }], opt)['ticket_types.0.sale_ends_at']).toBe('saleEndAfterStart');
  });
  it('maps & poster', () => {
    const e = validateEvent({ ...base, maps_url: 'https://evil.com', poster_url: 'http://x.com/a.png' }, null, opt);
    expect(e.maps_url).toBe('mapsInvalid');
    expect(e.poster_url).toBe('posterInvalid');
  });
});

describe('galat server', () => {
  it('normalisasi path', () => expect(normPath('ticket_types[1].price')).toBe('ticket_types.1.price'));
  it('petakan ke field', () => {
    const r = mapServerErrors({ message: 'x', problem: { errors: [{ path: 'ticket_types[0].quota', message: 'min 1' }, { path: 'title', message: 'pendek' }] } });
    expect(r.fields).toEqual({ 'ticket_types.0.quota': 'min 1', title: 'pendek' });
    expect(r.general).toBeNull();
  });
  it('tanpa path → umum', () => expect(mapServerErrors(new Error('Maksimal 4'))).toEqual({ fields: {}, general: 'Maksimal 4' }));
});
