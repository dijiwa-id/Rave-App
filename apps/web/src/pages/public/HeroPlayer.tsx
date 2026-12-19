import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useReducedMotion } from 'motion/react';
import { Disc3, Loader2, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { api } from '@/lib/api';
import type { Artist, MediaItem } from '@/lib/types';
import { HERO_CONTEXT, pickPopularTracks, type HeroTrack } from '@/lib/heroTracks';
import { sized } from '@/lib/media';
import { canSeekNow, setting, usePlatformConfig } from '@/lib/platform';
import { useDict } from '@/lib/i18n';
import { useAdCta } from '@/layouts/AdBreak';
import { useAuth } from '@/stores/auth';
import { currentAd, registerAdSurface, useAds } from '@/stores/ads';
import { trackToPlayable, usePlayer, type Playable } from '@/stores/player';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rave-primary';

/** Lagu "sering diputar": artis terpopuler beranda → lagu teratas (play_count) mereka. Tanpa endpoint baru. */
function usePopularTracks() {
  // Ditunda sampai browser idle agar tidak berebut dengan LCP hero.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (w.requestIdleCallback) {
      const h = w.requestIdleCallback(() => setReady(true), { timeout: 1500 });
      return () => (window as Window & { cancelIdleCallback?: (n: number) => void }).cancelIdleCallback?.(h);
    }
    const h = setTimeout(() => setReady(true), 400);
    return () => clearTimeout(h);
  }, []);
  return useQuery({
    queryKey: ['landing', 'hero-popular-tracks'],
    enabled: ready,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<HeroTrack[]> => {
      const home = await api<{ sections: { id: string; items: MediaItem[] }[] }>('/v1/catalog/home');
      const artists = (home.sections.find((s) => s.id === 'popular-artists')?.items ?? []).slice(0, 3);
      const details = await Promise.all(artists.map((a) => api<Pick<Artist, 'top_tracks'>>(`/v1/catalog/artists/${a.id}`).catch(() => null)));
      return pickPopularTracks(details.map((x) => x?.top_tracks as HeroTrack[] | undefined));
    },
  });
}

/** Equalizer: bergerak hanya saat `active` dan gerak tidak dikurangi (CSS, tanpa JS per frame). */
function Equalizer({ active }: { active: boolean }) {
  const reduce = useReducedMotion();
  return (
    <span className="flex h-4 items-end gap-[3px]" aria-hidden>
      {[0.5, 1, 0.7, 0.9].map((h, k) => (
        <span
          key={k}
          className="w-[3px] origin-bottom rounded-full bg-rave-primary"
          style={{
            height: `${h * 100}%`,
            transform: active && !reduce ? undefined : 'scaleY(0.35)',
            animation: active && !reduce ? `rave-eq ${0.9 + k * 0.15}s ease-in-out infinite` : undefined,
          }}
        />
      ))}
    </span>
  );
}

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Progress nyata — satu-satunya bagian yang berlangganan posisi (≈4×/dtk). Geser hanya bila kebijakan mengizinkan. */
function Progress({ label, shownDuration }: { label: string; shownDuration: number }) {
  const pos = usePlayer((s) => s.positionMs);
  const dur = usePlayer((s) => s.durationMs) || shownDuration;
  const seek = usePlayer((s) => s.seek);
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
  const canSeek = canSeekNow();
  return (
    <div>
      <div className="relative h-5">
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden border border-rave-ink bg-white/10" aria-hidden>
          <div className="h-full bg-rave-primary" style={{ width: `${pct}%` }} />
        </div>
        {canSeek ? (
          <input
            type="range"
            aria-label={label}
            aria-valuetext={`${mmss(pos)} / ${mmss(dur)}`}
            min={0}
            max={Math.max(dur, 1)}
            step={1000}
            value={Math.min(pos, dur)}
            onChange={(e) => seek(Number(e.target.value))}
            className={`absolute inset-0 size-full cursor-pointer opacity-0 ${FOCUS}`}
          />
        ) : (
          <span role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={Math.round(dur / 1000)} aria-valuenow={Math.round(pos / 1000)} className="absolute inset-0" />
        )}
      </div>
      <div className="flex justify-between font-label text-[11px] font-bold tabular-nums text-white/60">
        <span>{mmss(pos)}</span>
        <span>{mmss(dur)}</span>
      </div>
    </div>
  );
}

/** Sampul 48px; kosong / URL gagal dimuat → ikon Disc3 (seperti PlayerBar). */
function HeroCover({ src }: { src: string | null | undefined }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  if (!src || bad) {
    return (
      <span className="grid size-12 shrink-0 place-items-center border-2 border-rave-ink bg-rave-purple text-white/80" aria-hidden>
        <Disc3 className="size-6" />
      </span>
    );
  }
  return <img src={sized(src, 48)} width={48} height={48} alt="" onError={() => setBad(true)} className="size-12 shrink-0 rounded-none border-2 border-rave-ink object-cover" />;
}

/**
 * Jeda iklan (anonim, setelah pratinjau 30 dtk) di landing tidak punya AdBreakOverlay — kartu hero menampilkannya.
 * Logika & pelaporan impresi tetap di stores/ads.ts; ini hanya tampilan + kontrol.
 */
function HeroAd() {
  const d = useDict('common').ads;
  const h = useDict('public').heroVisual;
  const active = useAds((s) => s.active);
  const ad = currentAd({ active });
  const cta = useAdCta();
  if (!active || !ad) return null;
  const left = Math.max(0, Math.ceil(ad.duration_s - active.elapsedMs / 1000));
  const canSkip = ad.skippable_after_s != null && active.elapsedMs >= ad.skippable_after_s * 1000;
  const paused = active.paused;
  return (
    <section aria-label={d.breakRegion}>
      <p className="mb-2 text-[11px] leading-snug font-semibold text-white/70">{d.breakNotice}</p>
      <div className="flex items-center gap-3">
        <HeroCover src={ad.image_url} />
        <div className="min-w-0 flex-1" aria-live="polite">
          <p className="font-label text-[10px] font-bold tracking-[0.1em] text-rave-primary uppercase">{ad.label === 'Iklan' ? d.ad : ad.label}</p>
          <p className="truncate text-sm font-bold text-white">{ad.title}</p>
          <p className="truncate text-xs text-white/70">{ad.advertiser}</p>
        </div>
      </div>
      <div className="mt-2">
        <div className="flex h-5 items-center">
          <div className="h-1.5 w-full overflow-hidden border border-rave-ink bg-white/10" role="progressbar" aria-label={d.progress} aria-valuemin={0} aria-valuemax={ad.duration_s} aria-valuenow={Math.round(active.elapsedMs / 1000)}>
            <div className="h-full bg-rave-primary" style={{ width: `${Math.min(100, (active.elapsedMs / (ad.duration_s * 1000)) * 100)}%` }} />
          </div>
        </div>
        <div className="flex justify-between font-label text-[11px] font-bold tabular-nums text-white/60" aria-hidden>
          <span>{paused ? d.paused : mmss(active.elapsedMs)}</span>
          <span>{mmss(left * 1000)}</span>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => useAds.getState().toggle()}
          aria-label={paused ? h.play(ad.title) : h.pause(ad.title)}
          aria-pressed={!paused}
          className={`grid size-11 shrink-0 place-items-center rounded-none border-2 border-rave-ink bg-rave-primary text-rave-on-primary shadow-[3px_3px_0_#0b0a0c] ${FOCUS}`}
        >
          {paused ? <Play className="size-5 fill-current" /> : <Pause className="size-5 fill-current" />}
        </button>
        {ad.click_url && (
          <button type="button" onClick={() => cta(ad.click_url)} className={`min-h-10 border-2 border-white/40 px-3 font-label text-xs font-bold text-white uppercase hover:border-white ${FOCUS}`}>
            {ad.cta_label ?? d.learnMore}
          </button>
        )}
        {ad.skippable_after_s != null && (
          <button type="button" disabled={!canSkip} onClick={() => useAds.getState().skip()} className={`ml-auto min-h-10 px-2 font-label text-xs font-bold text-white/80 uppercase disabled:opacity-60 ${FOCUS}`}>
            {canSkip ? d.skip : (
              <>
                <span aria-hidden>{d.skipIn(Math.ceil((ad.skippable_after_s ?? 0) - active.elapsedMs / 1000))}</span>
                <span className="sr-only">{d.skip}</span>
              </>
            )}
          </button>
        )}
      </div>
      {!ad.is_house && (
        <Link to="/premium" className={`mt-2 block text-center text-xs font-semibold text-white/70 hover:text-white hover:underline ${FOCUS}`}>
          {d.goPremium}
        </Link>
      )}
    </section>
  );
}

function PlayerSkeleton() {
  return (
    <div role="status" aria-busy="true" className="animate-pulse" aria-label="…">
      <div className="flex items-center gap-3">
        <span className="size-12 shrink-0 border-2 border-rave-ink bg-white/10" />
        <span className="flex-1 space-y-2">
          <span className="block h-3.5 w-3/4 bg-white/10" />
          <span className="block h-3 w-1/2 bg-white/10" />
        </span>
      </div>
      <span className="mt-3 block h-1.5 bg-white/10" />
      <span className="mt-3 block h-12 w-full bg-white/10" />
    </div>
  );
}

/**
 * Kartu mini-player hero. Memakai pemutar global (`stores/player`) — bukan audio terpisah — sehingga lagu, status
 * putar/jeda, dan progress selalu sama dengan bar pemutar & bagian lain. Pemutaran hanya karena klik pengguna.
 * Aturan anonim (pratinjau 30 dtk, iklan) ditegakkan oleh store yang sama.
 */
function HeroPlayerCard({ fallback }: { fallback: ReactNode }) {
  const d = useDict('public').heroVisual;
  const anon = useAuth((s) => !s.accessToken);
  const popular = usePopularTracks();
  const current = usePlayer((s) => s.current);
  const playing = usePlayer((s) => s.playing);
  const buffering = usePlayer((s) => s.buffering);
  const [i, setI] = useState(0);
  const adActive = useAds((s) => !!s.active);

  // Sinkronkan saklar iklan dari konfigurasi (di app fan dilakukan AdBreakOverlay) agar aturan Super Admin berlaku di landing.
  const cfg = usePlatformConfig();
  const adsEnabled = setting<boolean>(cfg, 'ads.enabled', true) !== false;
  const adsAnon = setting<boolean>(cfg, 'ads.anonymous_enabled', true) !== false;
  useEffect(() => useAds.getState().setEnabled(adsEnabled), [adsEnabled]);
  useEffect(() => useAds.setState({ anonymousEnabled: adsAnon }), [adsAnon]);

  const defaults: Playable[] = useMemo(() => (popular.data ?? []).map(trackToPlayable), [popular.data]);

  if (adActive) return <HeroAd />;

  // Tidak ada lagu global & data populer belum ada → skeleton / fallback statis.
  if (!current && defaults.length === 0) return popular.isError || popular.isSuccess ? <>{fallback}</> : <PlayerSkeleton />;

  const shown: Playable = current ?? defaults[Math.min(i, defaults.length - 1)];
  const active = !!current;
  const on = active && (playing || buffering);
  const trackHref = shown.kind === 'track' ? `/app/track/${shown.id}` : null;
  const onPlayPause = () => {
    const s = usePlayer.getState();
    if (s.current) return s.toggle();
    void s.playQueue(defaults, Math.min(i, defaults.length - 1), HERO_CONTEXT);
  };
  const step = (dir: 1 | -1) => {
    const s = usePlayer.getState();
    if (s.current) return dir === 1 ? s.next() : s.prev();
    setI((k) => (k + dir + defaults.length) % defaults.length);
  };
  const title = shown.title;
  const multi = active || defaults.length > 1;

  return (
    <section aria-label={d.playerAria}>
      <div className="flex items-center gap-3">
        <HeroCover src={shown.image_url} />
        <div className="min-w-0 flex-1" aria-live="polite">
          {trackHref ? (
            <Link to={trackHref} className={`block truncate text-sm font-bold text-white hover:underline ${FOCUS}`}>{title}</Link>
          ) : (
            <p className="truncate text-sm font-bold text-white">{title}</p>
          )}
          {shown.subtitleHref ? (
            <Link to={shown.subtitleHref} className={`block truncate text-xs text-white/70 hover:underline ${FOCUS}`}>{shown.subtitle}</Link>
          ) : (
            <p className="truncate text-xs text-white/70">{shown.subtitle}</p>
          )}
        </div>
        <Equalizer active={on && playing} />
      </div>
      <div className="mt-2">
        {active ? <Progress label={d.position} shownDuration={shown.duration_ms} /> : (
          <div>
            <div className="flex h-5 items-center"><div className="h-1.5 w-full border border-rave-ink bg-white/10" aria-hidden /></div>
            <div className="flex justify-between font-label text-[11px] font-bold tabular-nums text-white/60"><span>0:00</span><span>{mmss(shown.duration_ms)}</span></div>
          </div>
        )}
      </div>
      <div className="mt-2 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
        <span aria-hidden />
        <div className="flex items-center justify-center gap-2">
        {multi && (
          <button type="button" onClick={() => step(-1)} aria-label={d.prevTrack} className={`grid size-10 place-items-center text-white/80 hover:text-white ${FOCUS}`}>
            <SkipBack className="size-5" />
          </button>
        )}
        <button
          type="button"
          onClick={onPlayPause}
          aria-label={on ? d.pause(title) : d.play(title)}
          aria-pressed={on}
          className={`grid size-11 shrink-0 place-items-center rounded-none border-2 border-rave-ink bg-rave-primary text-rave-on-primary shadow-[3px_3px_0_#0b0a0c] transition-transform active:translate-x-[2px] active:translate-y-[2px] active:shadow-none ${FOCUS}`}
        >
          {buffering ? (
            <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-label={d.loadingTrack} />
          ) : playing ? (
            <Pause className="size-5 fill-current" />
          ) : (
            <Play className="size-5 fill-current" />
          )}
        </button>
        {multi && (
          <button type="button" onClick={() => step(1)} aria-label={d.nextTrack} className={`grid size-10 place-items-center text-white/80 hover:text-white ${FOCUS}`}>
            <SkipForward className="size-5" />
          </button>
        )}
        </div>
        <p className="min-w-0 justify-self-end text-right font-label text-[10px] leading-tight font-bold tracking-[0.08em] text-white/60 uppercase">
          {anon ? d.preview : active ? '' : d.mostPlayed}
        </p>
      </div>
    </section>
  );
}

/** Pembungkus: mendaftarkan kartu sebagai permukaan iklan; "terlihat" bila ≥ ~50% di viewport (stores/ads.ts melewati jeda iklan bila tidak ada). */
export function HeroPlayer({ fallback }: { fallback: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = boxRef.current;
    const surface = registerAdSurface(false);
    let io: IntersectionObserver | null = null;
    if (el && typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver((es) => surface.setVisible(es[es.length - 1].isIntersecting), { threshold: 0.5 });
      io.observe(el);
    } else surface.setVisible(true);
    return () => {
      io?.disconnect();
      surface.unregister();
    };
  }, []);
  return (
    <div ref={boxRef}>
      <HeroPlayerCard fallback={fallback} />
    </div>
  );
}
