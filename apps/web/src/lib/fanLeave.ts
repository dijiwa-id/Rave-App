// Audio & iklan di luar FanLayout (keputusan pemilik #114, 2026-12-21): PAUSE saat meninggalkan area fan
// (kontrol, media session & overlay iklan hanya ada di FanLayout), lanjut otomatis saat kembali — hanya bila tadi sedang berbunyi.
import { useAds } from '@/stores/ads';
import { setFanAway, takeAdStartedAway } from '@/stores/fanPresence';
import { usePlayer } from '@/stores/player';

let resumeMusic = false;
let resumeAd = false;

export function pauseOnLeave() {
  setFanAway(true);
  const ad = useAds.getState().active;
  resumeAd = !!ad && !ad.paused;
  if (resumeAd) useAds.getState().toggle();
  resumeMusic = !ad && usePlayer.getState().playing;
  if (resumeMusic) usePlayer.getState().toggle();
}

export function resumeOnReturn() {
  setFanAway(false);
  const ad = useAds.getState().active;
  const startedAway = takeAdStartedAway();
  if ((resumeAd || startedAway) && ad?.paused) useAds.getState().toggle();
  else if (resumeMusic && !ad && !usePlayer.getState().playing) usePlayer.getState().toggle();
  resumeAd = resumeMusic = false;
}
