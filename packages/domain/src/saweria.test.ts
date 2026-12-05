import { describe, expect, it } from 'vitest';
import { BIG_TIP_IDR, CENSORED_TEXT, isDonationTextBlocked, sanitizeDonationText, saweriaSignatureOf, tipAlertSeconds, verifySaweriaSignature } from './saweria.js';

const F = { version: '2022.01', id: 'abc-123', amount_raw: 50000, donator_name: 'Budi', donator_email: 'budi@example.com' };

describe('saweria: tanda tangan webhook', () => {
  it('tanda tangan benar diterima; salah/hilang/beda panjang ditolak', () => {
    const sig = saweriaSignatureOf(F, 'kunci-rahasia');
    expect(verifySaweriaSignature(F, sig, 'kunci-rahasia')).toBe(true);
    expect(verifySaweriaSignature(F, sig.toUpperCase(), 'kunci-rahasia')).toBe(true);
    expect(verifySaweriaSignature(F, sig, 'kunci-lain')).toBe(false);
    expect(verifySaweriaSignature({ ...F, amount_raw: 99999 }, sig, 'kunci-rahasia')).toBe(false);
    expect(verifySaweriaSignature(F, undefined, 'kunci-rahasia')).toBe(false);
    expect(verifySaweriaSignature(F, 'pendek', 'kunci-rahasia')).toBe(false);
    expect(verifySaweriaSignature(F, sig, '')).toBe(false);
  });
});

describe('saweria: sensor teks donasi', () => {
  it('pesan wajar lolos utuh (termasuk kata yang mirip: masuk, casual, bang satu)', () => {
    for (const t of ['Semangat manggungnya!', 'Lagunya masuk banget', 'casual aja bang satu lagi dong', 'pasukan setia Senja']) {
      expect(sanitizeDonationText(t)).toEqual({ text: t, censored: false });
    }
  });
  it('tautan eksternal disensor, juga saat sensor kata dimatikan', () => {
    expect(sanitizeDonationText('cek https://situs.example/x').text).toBe(CENSORED_TEXT);
    expect(sanitizeDonationText('kunjungi www.contoh.com', false).censored).toBe(true);
    expect(sanitizeDonationText('main di slotgacor88.xyz').censored).toBe(true);
  });
  it('judi online & makian disensor, termasuk variasi leetspeak/huruf berulang/dipisah spasi', () => {
    for (const t of ['SLOT GACOR hari ini', 's10t g4c0r', 'togeeel', 'jud1 0nl1ne', 'dasar anjing', 'asu']) expect(isDonationTextBlocked(t)).toBe(true);
    expect(sanitizeDonationText('togel', false).censored).toBe(false); // sensor kata dimatikan
  });
  it('karakter kontrol dibuang', () => expect(sanitizeDonationText('halo\u0007\nteman').text).toBe('halo  teman'));
});

describe('saweria: durasi alert', () => {
  it('dasar untuk nominal biasa, 2× untuk ≥ Rp100.000', () => {
    expect(tipAlertSeconds(5000, 15)).toBe(15);
    expect(tipAlertSeconds(BIG_TIP_IDR, 15)).toBe(30);
  });
});
