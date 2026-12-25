import { describe, expect, it } from 'vitest';
import { shouldShowTermsNotice } from './termsNotice';

const base = { required: true, version: '2', dismissed: null, pathname: '/app', placement: 'overlay' as const, inlineHost: false };

describe('shouldShowTermsNotice', () => {
  it('tampil bila diwajibkan & belum ditutup', () => expect(shouldShowTermsNotice(base)).toBe(true));
  it('tidak tampil tanpa kewajiban / versi, atau sudah ditutup untuk versi ini', () => {
    expect(shouldShowTermsNotice({ ...base, required: false })).toBe(false);
    expect(shouldShowTermsNotice({ ...base, version: undefined })).toBe(false);
    expect(shouldShowTermsNotice({ ...base, dismissed: '2' })).toBe(false);
    expect(shouldShowTermsNotice({ ...base, dismissed: '1' })).toBe(true);
  });
  it('tidak tampil saat membaca ketentuan/privasi', () => {
    expect(shouldShowTermsNotice({ ...base, pathname: '/ketentuan' })).toBe(false);
    expect(shouldShowTermsNotice({ ...base, pathname: '/privasi' })).toBe(false);
  });
  it('overlay mengalah bila shell punya strip inline; inline tetap tampil', () => {
    expect(shouldShowTermsNotice({ ...base, inlineHost: true })).toBe(false);
    expect(shouldShowTermsNotice({ ...base, inlineHost: true, placement: 'inline' })).toBe(true);
  });
});
