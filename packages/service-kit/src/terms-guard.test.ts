import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settings } from './settings.js';
import { requireTermsAccepted, resetTermsGuardCache, type TermsStatus } from './terms-guard.js';

const U = { sub: '0190b1c2-0000-7000-8000-000000000001', roles: ['user'] };

describe('requireTermsAccepted', () => {
  beforeEach(() => resetTermsGuardCache());
  afterEach(() => settings.apply({ 'legal.terms_version': '' }));

  it('versi kosong → lolos tanpa memanggil iam', async () => {
    settings.apply({ 'legal.terms_version': '' });
    const f = vi.fn();
    await expect(requireTermsAccepted('t', U, f)).resolves.toBeUndefined();
    expect(f).not.toHaveBeenCalled();
  });

  it('versi terisi & belum setuju → 403 TERMS_NOT_ACCEPTED; sudah setuju → lolos & di-cache', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    const st: TermsStatus = { terms_version: '1.0', accepted_version: null, accepted: false };
    const f = vi.fn(async () => ({ ...st }));
    await expect(requireTermsAccepted('t', U, f)).rejects.toMatchObject({ status: 403, extra: { code: 'TERMS_NOT_ACCEPTED', terms_version: '1.0' } });
    await expect(requireTermsAccepted('t', U, f)).rejects.toMatchObject({ status: 403 }); // penolakan tidak di-cache
    st.accepted = true;
    st.accepted_version = '1.0';
    await requireTermsAccepted('t', U, f);
    await requireTermsAccepted('t', U, f);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('versi naik → cache lama tidak berlaku', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    const f = vi.fn(async () => ({ terms_version: '1.0', accepted_version: '1.0', accepted: true }));
    await requireTermsAccepted('t', U, f);
    settings.apply({ 'legal.terms_version': '2.0' });
    f.mockResolvedValue({ terms_version: '2.0', accepted_version: '1.0', accepted: false });
    await expect(requireTermsAccepted('t', U, f)).rejects.toMatchObject({ status: 403 });
  });

  it('iam gagal → galat diteruskan (gagal tertutup); aktor service/non-uuid dilewati', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    await expect(requireTermsAccepted('t', U, async () => { throw new Error('iam down'); })).rejects.toThrow('iam down');
    const f = vi.fn();
    await requireTermsAccepted('t', { sub: 'svc', roles: ['service'] }, f);
    await requireTermsAccepted('t', { sub: U.sub, roles: ['service'] }, f);
    await requireTermsAccepted('t', null, f);
    expect(f).not.toHaveBeenCalled();
  });

  it('iam sudah reset versi (accepted tanpa terms_version) → lolos dan tidak di-cache', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    const f = vi.fn(async () => ({ terms_version: null, accepted_version: null, accepted: true }));
    await requireTermsAccepted('t', U, f);
    await requireTermsAccepted('t', U, f);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('single-flight: permintaan paralel satu pengguna hanya memanggil iam sekali; galat tidak mengunci', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    let n = 0;
    const f = vi.fn(async () => {
      n++;
      await new Promise((r) => setTimeout(r, 20));
      if (n === 1) throw new Error('iam down');
      return { terms_version: '1.0', accepted_version: '1.0', accepted: true };
    });
    const first = await Promise.allSettled(Array.from({ length: 10 }, () => requireTermsAccepted('t', U, f)));
    expect(f).toHaveBeenCalledTimes(1);
    expect(first.every((r) => r.status === 'rejected')).toBe(true);
    await requireTermsAccepted('t', U, f); // pulih: coba lagi, berhasil
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('cache penuh → entri tertua dibuang, bukan seluruh cache', async () => {
    settings.apply({ 'legal.terms_version': '1.0' });
    const ok = vi.fn(async () => ({ terms_version: '1.0', accepted_version: '1.0', accepted: true }));
    const id = (i: number) => `0190b1c2-0000-7000-8000-${String(i).padStart(12, '0')}`;
    for (let i = 0; i < 5001; i++) await requireTermsAccepted('t', { sub: id(i) }, ok);
    expect(ok).toHaveBeenCalledTimes(5001);
    await requireTermsAccepted('t', { sub: id(5000) }, ok); // terbaru masih di cache
    await requireTermsAccepted('t', { sub: id(2500) }, ok);
    expect(ok).toHaveBeenCalledTimes(5001);
    await requireTermsAccepted('t', { sub: id(0) }, ok); // tertua sudah dibuang
    expect(ok).toHaveBeenCalledTimes(5002);
  });
});
