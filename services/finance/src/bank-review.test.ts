import { describe, expect, it } from 'vitest';
import { evaluateHolder, namesMatch, nameTokens, payoutAllowed, payoutHeld } from './bank-review.js';

describe('nama pemilik rekening vs nama KYC', () => {
  it('huruf besar/kecil, spasi ganda, tanda baca', () => {
    expect(namesMatch('BUDI  SANTOSO', 'Budi Santoso')).toBe(true);
    expect(namesMatch("  budi-santoso. ", 'Budi Santoso')).toBe(true);
    expect(namesMatch("Dewi O'Brien", 'dewi obrien')).toBe(true);
  });
  it('gelar & sapaan dibuang', () => {
    expect(namesMatch('Bpk. H. Budi Santoso, S.E., M.M.', 'Budi Santoso')).toBe(true);
    expect(namesMatch('Dr. Siti Aminah S.Kom', 'Siti Aminah')).toBe(true);
    expect(namesMatch('Hj Siti Aminah', 'SITI AMINAH')).toBe(true);
    expect(namesMatch('IBU Ratna Sari', 'Ratna Sari')).toBe(true);
    expect(namesMatch('Budi Santoso', 'Ir. Budi Santoso, S.T.')).toBe(true);
  });
  it('urutan token boleh beda bila himpunan sama', () => {
    expect(namesMatch('Santoso Budi', 'Budi Santoso')).toBe(true);
  });
  it('multiset: token ganda dihitung ("Budi Budi" ≠ "Budi")', () => {
    expect(namesMatch('Budi Budi', 'Budi')).toBe(false);
    expect(namesMatch('Budi Budi', 'budi  BUDI')).toBe(true);
  });
  it('token ambigu hanya dibuang di ujung yang tepat, tidak di tengah / tidak sebagai token pertama', () => {
    expect(namesMatch('Mas Ahmad', 'Ahmad')).toBe(false); // "Mas" bagian nama
    expect(namesMatch('Siti Sant', 'Siti')).toBe(false);
    expect(namesMatch('Ahmad Ma Rif', 'Ahmad Rif')).toBe(false); // di tengah
    expect(namesMatch('St Budi', 'Budi')).toBe(false); // gelar belakang di depan = bukan gelar
    expect(namesMatch('Budi Santoso S.E. M.M.', 'Budi Santoso')).toBe(true); // gelar belakang di ujung
    expect(namesMatch('Ir. Budi Santoso', 'Budi Santoso')).toBe(true); // awalan Ir
    expect(namesMatch('Budi Se', 'Budi')).toBe(true);
    expect(namesMatch('Tn Budi', 'Budi')).toBe(true);
    expect(namesMatch('Ny', 'Ny')).toBe(true); // nama tunggal tidak dikosongkan
  });
  it('nama tunggal', () => {
    expect(namesMatch('Madonna', 'MADONNA')).toBe(true);
    expect(namesMatch('Madonna', 'Madonna Ciccone')).toBe(false);
    expect(nameTokens('Dr.')).toEqual(['dr']); // semua token gelar: jangan dikosongkan
  });
  it('nama berbeda / token kurang / kosong tidak cocok', () => {
    expect(namesMatch('Budi Santoso', 'Budi Santosa')).toBe(false);
    expect(namesMatch('Budi', 'Budi Santoso')).toBe(false);
    expect(namesMatch('Budi Santoso', 'Siti Aminah')).toBe(false);
    expect(namesMatch('!!!', 'Budi')).toBe(false);
    expect(namesMatch('', '')).toBe(false);
  });
  it('evaluateHolder: org selalu ditinjau; nama KYC tak terbaca → ditinjau', () => {
    expect(evaluateHolder({ isOrg: true, holder: 'PT Rave', kycName: 'PT Rave' })).toEqual({ status: 'needs_review', reason: 'organization' });
    expect(evaluateHolder({ isOrg: false, holder: 'Budi', kycName: null })).toEqual({ status: 'needs_review', reason: 'kyc_name_unavailable' });
    expect(evaluateHolder({ isOrg: false, holder: 'Budi', kycName: 'BUDI' })).toEqual({ status: 'matched', reason: null });
    expect(evaluateHolder({ isOrg: false, holder: 'Andi', kycName: 'Budi' })).toEqual({ status: 'needs_review', reason: 'name_mismatch' });
  });
  it('payout hanya untuk rekening matched/approved/legacy', () => {
    for (const s of ['matched', 'approved', 'legacy', null]) expect(payoutAllowed(s) && !payoutHeld(s)).toBe(true);
    for (const s of ['needs_review', 'rejected']) expect(payoutAllowed(s) || !payoutHeld(s)).toBe(false);
  });
});
