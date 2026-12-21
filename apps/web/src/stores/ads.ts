import { create } from 'zustand';
import { api } from '@/lib/api';
import type { AdBreakRequest, AdBreakResponse, AdCreative, AdImpressionEvent } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import type { Playable } from '@/stores/player';
import { isFanAway, markAdStartedAway } from '@/stores/fanPresence';

// Jeda iklan tier Gratis (docs/API.md §11). Pemutar memanggil `runAdBreak(next)` HANYA saat lagu/episode
// selesai alami, sebelum item berikutnya mulai — tidak pernah memotong lagu, tidak pada klik next/prev.
// Iklan bersifat best-effort: setiap kegagalan (jaringan, timeout, audio rusak) → langsung lanjut memutar.

const REQUEST_TIMEOUT_MS = 4000;
const TICK_MS = 250;

interface ActiveBreak {
  breakId: string | null;
  ads: AdCreative[];
  index: number;
  elapsedMs: number;
  paused: boolean;
}

interface AdsState {
  /** `ads.enabled` dari konfigurasi publik — disinkronkan oleh AdBreakOverlay. */
  enabled: boolean;
  /** `ads.anonymous_enabled`: pengguna anonim mendapat satu iklan setelah pratinjau 30 dtk berakhir. */
  anonymousEnabled: boolean;
  /** true selama permintaan jeda berjalan atau iklan diputar → kontrol pemutar dikunci. */
  busy: boolean;
  active: ActiveBreak | null;
  volume: number;
  setEnabled: (v: boolean) => void;
  setVolume: (v: number) => void;
  toggle: () => void;
  skip: () => void;
  click: () => void;
}

// ---- Status internal pemutaran iklan (di luar store agar tidak memicu render) ----
let adAudio: HTMLAudioElement | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
/** Pengawas iklan audio: stream macet tanpa `error`/`ended` tidak boleh mengunci player selamanya. */
let watchdog: ReturnType<typeof setInterval> | null = null;
const AD_STALL_TICKS = 8; // ~8 dtk tanpa kemajuan → lanjut sebagai kartu bertimer
let lastTick = 0;
let finishBreak: (() => void) | null = null;

// ---- Permukaan iklan terlihat ----
// Iklan hanya boleh diminta/diputar (dan impresi dikirim) bila ada permukaan yang benar-benar menampilkannya:
// AdBreakOverlay (selalu terlihat selama ter-mount) atau kartu hero landing (terlihat di viewport).
const visibleSurfaces = new Set<symbol>();
/** Daftarkan permukaan iklan; `setVisible(true/false)` dipanggil saat keterlihatannya berubah. Kembalikan fungsi lepas. */
export function registerAdSurface(initiallyVisible = false): { setVisible: (v: boolean) => void; unregister: () => void } {
  const id = Symbol('ad-surface');
  if (initiallyVisible) visibleSurfaces.add(id);
  return {
    setVisible: (v) => void (v ? visibleSurfaces.add(id) : visibleSurfaces.delete(id)),
    unregister: () => void visibleSurfaces.delete(id),
  };
}
export const adSurfaceVisible = () => visibleSurfaces.size > 0;

function sendEvent(id: string, event: AdImpressionEvent) {
  void api(`/v1/ads/impressions/${id}/events`, { body: { event } }).catch(() => {});
}

function stopMedia() {
  if (timer) clearInterval(timer);
  timer = null;
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
  if (adAudio) {
    adAudio.onended = adAudio.onerror = adAudio.ontimeupdate = null;
    adAudio.pause();
    adAudio.removeAttribute('src');
    adAudio = null;
  }
}

export const useAds = create<AdsState>((set, get) => ({
  enabled: true,
  anonymousEnabled: true,
  busy: false,
  active: null,
  volume: 0.8,
  setEnabled: (enabled) => set({ enabled }),
  setVolume(volume) {
    set({ volume });
    if (adAudio) adAudio.volume = volume;
  },
  toggle() {
    const a = get().active;
    if (!a) return;
    const paused = !a.paused;
    set({ active: { ...a, paused } });
    if (adAudio) {
      if (paused) adAudio.pause();
      else void adAudio.play().catch(() => {});
    }
    lastTick = performance.now();
  },
  skip() {
    const a = get().active;
    const ad = a?.ads[a.index];
    if (!a || !ad || ad.skippable_after_s == null || a.elapsedMs < ad.skippable_after_s * 1000) return;
    sendEvent(ad.impression_id, 'skip');
    advance();
  },
  click() {
    const a = get().active;
    const ad = a?.ads[a.index];
    if (ad) sendEvent(ad.impression_id, 'click');
  },
}));

/** Iklan aktif saat ini (atau null). */
export function currentAd(s: Pick<AdsState, 'active'>): AdCreative | null {
  return s.active ? (s.active.ads[s.active.index] ?? null) : null;
}

function setElapsed(ms: number) {
  const a = useAds.getState().active;
  if (a) useAds.setState({ active: { ...a, elapsedMs: ms } });
}

/** Timer kartu display (dan fallback bila audio iklan gagal). Berhenti saat dijeda. */
function startTimer(ad: AdCreative) {
  if (timer) clearInterval(timer);
  lastTick = performance.now();
  timer = setInterval(() => {
    const a = useAds.getState().active;
    if (!a) return;
    const now = performance.now();
    const dt = now - lastTick;
    lastTick = now;
    if (a.paused) return;
    const ms = a.elapsedMs + dt;
    if (ms >= ad.duration_s * 1000) {
      sendEvent(ad.impression_id, 'complete');
      advance();
    } else setElapsed(ms);
  }, TICK_MS);
}

function playAd(index: number) {
  stopMedia();
  const a = useAds.getState().active;
  const ad = a?.ads[index];
  if (!a || !ad) return endBreak();
  // Jeda iklan yang mulai saat pengguna di luar FanLayout (#114): mulai dalam keadaan dijeda, dilanjutkan saat kembali.
  const startPaused = isFanAway();
  if (startPaused) markAdStartedAway();
  useAds.setState({ active: { ...a, index, elapsedMs: 0, paused: startPaused } });
  sendEvent(ad.impression_id, 'start');
  if (ad.type === 'audio' && ad.audio_url) {
    const el = new Audio(ad.audio_url);
    adAudio = el;
    el.volume = useAds.getState().volume;
    let fellBack = false;
    const fallback = () => {
      if (fellBack || adAudio !== el) return;
      fellBack = true;
      if (watchdog) clearInterval(watchdog);
      watchdog = null;
      el.onended = el.onerror = el.ontimeupdate = null;
      el.pause();
      adAudio = null;
      startTimer(ad); // lanjut sebagai kartu bertimer dari posisi terakhir
    };
    el.ontimeupdate = () => setElapsed(el.currentTime * 1000);
    el.onended = () => {
      sendEvent(ad.impression_id, 'complete');
      advance();
    };
    el.onerror = fallback;
    let lastT = -1;
    let stuck = 0;
    watchdog = setInterval(() => {
      if (adAudio !== el) return;
      if (useAds.getState().active?.paused) return;
      if (el.currentTime === lastT) {
        if (++stuck >= AD_STALL_TICKS) fallback();
      } else {
        lastT = el.currentTime;
        stuck = 0;
      }
    }, 1000);
    if (!startPaused) el.play().catch(fallback);
  } else startTimer(ad);
}

function advance() {
  const a = useAds.getState().active;
  if (!a) return;
  if (a.index + 1 < a.ads.length) playAd(a.index + 1);
  else endBreak();
}

function endBreak() {
  stopMedia();
  useAds.setState({ active: null, busy: false });
  const done = finishBreak;
  finishBreak = null;
  done?.();
}

/** Pendengar yang mungkin menerima iklan: iklan aktif global dan (login bukan Premium, atau anonim bila iklan anonim aktif). */
function eligible() {
  const { accessToken, user } = useAuth.getState();
  const a = useAds.getState();
  if (!a.enabled) return false;
  if (!accessToken || !user) return a.anonymousEnabled;
  return !user.premium;
}
/** Anonim + iklan anonim aktif → pratinjau yang berakhir diikuti iklan lalu pratinjau berikutnya (stores/player.ts). */
export const anonymousAdsOn = () => {
  const a = useAds.getState();
  return a.enabled && a.anonymousEnabled && !useAuth.getState().accessToken;
};

/**
 * Minta jeda iklan sebelum `next` diputar; resolve setelah semua iklan selesai (atau segera bila tidak ada).
 * Tidak pernah reject.
 */
export async function runAdBreak(next: Playable): Promise<void> {
  // Tanpa permukaan iklan terlihat → lewati jeda ini (seperti no_fill): tanpa permintaan, tanpa impresi.
  if (!eligible() || useAds.getState().busy || !adSurfaceVisible()) return;
  useAds.setState({ busy: true });
  const body: AdBreakRequest = {
    placement: next.kind === 'episode' ? 'podcast_preroll' : 'between_tracks',
    content: {
      kind: next.kind,
      id: next.id,
      ...(next.premium ? { premium: true } : {}),
      ...(next.content_warning ? { content_warning: true } : {}),
    },
  };
  let res: AdBreakResponse | null = null;
  try {
    res = await Promise.race([
      api<AdBreakResponse>('/v1/ads/break', { body }),
      new Promise<null>((r) => setTimeout(() => r(null), REQUEST_TIMEOUT_MS)),
    ]);
  } catch {
    res = null;
  }
  if (!res?.ads?.length || !eligible() || !adSurfaceVisible()) {
    useAds.setState({ busy: false });
    return;
  }
  const ads = res.ads;
  return new Promise<void>((resolve) => {
    finishBreak = resolve;
    useAds.setState({ active: { breakId: res.break_id, ads, index: 0, elapsedMs: 0, paused: false } });
    playAd(0);
  });
}

/** Hentikan jeda (mis. logout) dan lanjutkan pemutar. */
export function abortAdBreak() {
  if (useAds.getState().active) endBreak();
}
