import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.fn();
vi.mock('@/lib/api', () => ({ api: (...a: unknown[]) => api(...a) }));

import { adSurfaceVisible, registerAdSurface, runAdBreak, useAds } from './ads';
import type { Playable } from './player';

const next = { kind: 'track', id: 't1' } as unknown as Playable;
const ad = { impression_id: 'i1', type: 'display', advertiser: 'A', title: 'T', duration_s: 1, skippable_after_s: null, label: 'Iklan', is_house: false, audio_url: null, click_url: null, cta_label: null, image_url: null };

beforeEach(() => {
  api.mockReset();
  useAds.setState({ enabled: true, anonymousEnabled: true, busy: false, active: null });
});

describe('gating permukaan iklan', () => {
  it('tanpa permukaan terlihat: tidak ada permintaan break maupun impresi, resolve segera', async () => {
    await runAdBreak(next);
    expect(api).not.toHaveBeenCalled();
    expect(useAds.getState().active).toBeNull();
    expect(useAds.getState().busy).toBe(false);
  });

  it('permukaan terdaftar tetapi tidak terlihat: sama seperti tanpa permukaan', async () => {
    const s = registerAdSurface(false);
    await runAdBreak(next);
    expect(api).not.toHaveBeenCalled();
    s.unregister();
  });

  it('permukaan terlihat: break diminta dan impresi start dikirim', async () => {
    const s = registerAdSurface(false);
    s.setVisible(true);
    expect(adSurfaceVisible()).toBe(true);
    api.mockImplementation(async (path: string) => (path === '/v1/ads/break' ? { break_id: 'b1', ads: [ad] } : undefined));
    void runAdBreak(next);
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/v1/ads/impressions/i1/events', { body: { event: 'start' } }));
    expect(api.mock.calls[0][0]).toBe('/v1/ads/break');
    s.unregister();
    expect(adSurfaceVisible()).toBe(false);
  });

  it('permukaan hilang saat permintaan berjalan: iklan tidak diputar, tanpa impresi', async () => {
    const s = registerAdSurface(true);
    api.mockImplementation(async (path: string) => {
      if (path === '/v1/ads/break') {
        s.setVisible(false);
        return { break_id: 'b2', ads: [ad] };
      }
    });
    await runAdBreak(next);
    expect(api).toHaveBeenCalledTimes(1);
    expect(useAds.getState().active).toBeNull();
    expect(useAds.getState().busy).toBe(false);
    s.unregister();
  });
});
