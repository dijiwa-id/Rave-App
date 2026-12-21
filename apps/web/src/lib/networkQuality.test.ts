import { describe, expect, it } from 'vitest';
import { requestQuality } from './networkQuality';

describe('kualitas auto mengikuti jaringan', () => {
  it('tanpa Network Information API → perilaku lama (auto apa adanya)', () => {
    expect(requestQuality('auto', null)).toBe('auto');
    expect(requestQuality('auto', {})).toBe('auto');
  });

  it('hemat data / 2G / bandwidth rendah → Hemat (AAC 64)', () => {
    expect(requestQuality('auto', { saveData: true, effectiveType: '4g' })).toBe('low');
    expect(requestQuality('auto', { effectiveType: 'slow-2g' })).toBe('low');
    expect(requestQuality('auto', { effectiveType: '2g' })).toBe('low');
    expect(requestQuality('auto', { effectiveType: '3g', downlink: 0.35 })).toBe('low');
  });

  it('jaringan cukup → auto (server memilih Normal); tidak pernah menaikkan kualitas', () => {
    expect(requestQuality('auto', { effectiveType: '4g', downlink: 10 })).toBe('auto');
    expect(requestQuality('auto', { effectiveType: '3g', downlink: 1.5 })).toBe('auto');
    expect(requestQuality('auto', { effectiveType: '4g', downlink: 0 })).toBe('auto');
  });

  it('pilihan manual pengguna tidak diubah, termasuk di jaringan lambat', () => {
    for (const q of ['low', 'normal', 'high', 'lossless'] as const) {
      expect(requestQuality(q, { effectiveType: '2g', saveData: true })).toBe(q);
    }
  });
});
