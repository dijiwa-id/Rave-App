import { describe, expect, it } from 'vitest';
import { clampRange, previewByteCap } from './preview-cap.js';

describe('previewByteCap — pratinjau anonim dibatasi di server (#8)', () => {
  it('lagu 3 menit 160 kbps (~3,6 MB): potongan 30 dtk jauh di bawah ukuran penuh', () => {
    const total = 3_600_000;
    const cap = previewByteCap(total, 180_000, 30_000);
    expect(cap).toBeGreaterThan(total * (30 / 180)); // cukup untuk 30 dtk
    expect(cap).toBeLessThan(total * 0.3); // tapi bukan lagu penuh
  });
  it('berkas lebih kecil dari batas → seluruh berkas', () => {
    expect(previewByteCap(10_000, 20_000, 30_000)).toBe(10_000);
  });
  it('durasi tidak diketahui → batas dari bitrate maksimum, tetap jauh di bawah lagu panjang', () => {
    const cap = previewByteCap(50_000_000, 0, 30_000);
    expect(cap).toBeLessThan(5_000_000);
    expect(cap).toBeGreaterThan(30 * 20_000);
  });
  it('ukuran tidak valid → 0', () => {
    expect(previewByteCap(0, 1000, 1000)).toBe(0);
    expect(previewByteCap(NaN, 1000, 1000)).toBe(0);
  });
});

describe('clampRange', () => {
  it('tanpa Range → seluruh potongan', () => expect(clampRange(undefined, 1000)).toEqual({ start: 0, end: 999, partial: false }));
  it('Range dalam batas dipertahankan', () => expect(clampRange('bytes=100-199', 1000)).toEqual({ start: 100, end: 199, partial: true }));
  it('akhir melewati batas dijepit', () => expect(clampRange('bytes=900-999999', 1000)).toEqual({ start: 900, end: 999, partial: true }));
  it('terbuka (bytes=500-) dijepit ke batas', () => expect(clampRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999, partial: true }));
  it('mulai di luar batas → 416', () => expect(clampRange('bytes=1000-', 1000)).toBe('unsatisfiable'));
  it('sufiks dihitung dari potongan, bukan berkas penuh', () => expect(clampRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999, partial: true }));
  it('header aneh diabaikan, tetap dijepit', () => expect(clampRange('foo', 1000)).toEqual({ start: 0, end: 999, partial: false }));
});
