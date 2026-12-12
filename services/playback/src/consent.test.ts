import { beforeEach, describe, expect, it, vi } from 'vitest';

const callService = vi.fn();
vi.mock('@rave/service-kit', () => ({ callService: (...a: unknown[]) => callService(...a) }));

const { sharedCity } = await import('./consent.js');

describe('sharedCity — consent aggregate_sharing (UU PDP)', () => {
  beforeEach(() => callService.mockReset());

  it('setuju → kota dipakai', async () => {
    callService.mockResolvedValue({ consents: { aggregate_sharing: true } });
    expect(await sharedCity('playback', 'u-setuju', 'Bandung')).toBe('Bandung');
  });
  it('tidak ada persetujuan → kota dibuang', async () => {
    callService.mockResolvedValue({ consents: { ads: true } });
    expect(await sharedCity('playback', 'u-tanpa', 'Bandung')).toBeNull();
  });
  it('IAM tak terjangkau → gagal tertutup (kota dibuang), tidak di-cache', async () => {
    callService.mockRejectedValueOnce(new Error('down'));
    expect(await sharedCity('playback', 'u-down', 'Bandung')).toBeNull();
    callService.mockResolvedValue({ consents: { aggregate_sharing: true } });
    expect(await sharedCity('playback', 'u-down', 'Bandung')).toBe('Bandung');
  });
  it('tanpa kota atau tanpa pengguna → null tanpa memanggil IAM', async () => {
    expect(await sharedCity('playback', 'u1', null)).toBeNull();
    expect(await sharedCity('playback', null, 'Bandung')).toBeNull();
    expect(callService).not.toHaveBeenCalled();
  });
});
