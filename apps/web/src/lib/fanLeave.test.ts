// #114 (keputusan pemilik 2026-12-21): audio & iklan dijeda saat keluar FanLayout, lanjut saat kembali bila tadi berbunyi.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const player = { playing: false, toggle: vi.fn() };
const ads: { active: { paused: boolean } | null; toggle: ReturnType<typeof vi.fn> } = { active: null, toggle: vi.fn() };
vi.mock('@/stores/player', () => ({ usePlayer: { getState: () => player } }));
vi.mock('@/stores/ads', () => ({ useAds: { getState: () => ads } }));

const { pauseOnLeave, resumeOnReturn } = await import('./fanLeave');
const presence = await import('@/stores/fanPresence');

beforeEach(() => {
  player.playing = false;
  player.toggle = vi.fn(() => { player.playing = !player.playing; });
  ads.active = null;
  ads.toggle = vi.fn(() => { if (ads.active) ads.active.paused = !ads.active.paused; });
  presence.setFanAway(false);
  presence.takeAdStartedAway();
});

describe('fanLeave', () => {
  it('musik berbunyi → dijeda saat keluar, lanjut saat kembali', () => {
    player.playing = true;
    pauseOnLeave();
    expect(player.playing).toBe(false);
    expect(presence.isFanAway()).toBe(true);
    resumeOnReturn();
    expect(player.playing).toBe(true);
    expect(presence.isFanAway()).toBe(false);
  });

  it('musik sudah dijeda pengguna → tetap dijeda saat kembali', () => {
    pauseOnLeave();
    resumeOnReturn();
    expect(player.toggle).not.toHaveBeenCalled();
  });

  it('iklan berjalan → iklan yang dijeda (bukan musik), lanjut saat kembali', () => {
    ads.active = { paused: false };
    pauseOnLeave();
    expect(ads.active.paused).toBe(true);
    expect(player.toggle).not.toHaveBeenCalled();
    resumeOnReturn();
    expect(ads.active.paused).toBe(false);
  });

  it('iklan yang mulai (dijeda) saat di luar → dilanjutkan saat kembali', () => {
    pauseOnLeave();
    ads.active = { paused: true };
    presence.markAdStartedAway();
    resumeOnReturn();
    expect(ads.active.paused).toBe(false);
  });
});
