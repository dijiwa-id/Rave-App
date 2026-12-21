import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Hero, RaveBand } from './LandingHero';
import { PublicNav } from './PublicChrome';
import { CmsBlock, isPreview } from '@/lib/landing';
import type { LandingSectionId } from '@rave/domain/landing';
import { useDict } from '@/lib/i18n';

// Section di bawah hero + footer: chunk terpisah, dimuat & dipasang setelah hero tampil (lihat useAfterHero).
const LandingSections = lazy(() => import('./LandingSections'));
const LandingFooter = lazy(() => import('./LandingSections').then((m) => ({ default: m.LandingFooter })));

/** Label pembungkus CMS hanya dipakai di pratinjau Editor Landing → kamus `cms` tidak dimuat untuk pengunjung biasa. */
function PreviewBlock({ id, children }: { id: LandingSectionId | 'hero' | 'band'; children: ReactNode }) {
  const names = useDict('cms').sectionNames;
  return (
    <CmsBlock id={id} label={names[id]}>
      {children}
    </CmsBlock>
  );
}
function Block({ id, children }: { id: LandingSectionId | 'hero' | 'band'; children: ReactNode }): ReactNode {
  return isPreview() ? <PreviewBlock id={id}>{children}</PreviewBlock> : <>{children}</>;
}

/**
 * Menunda pemasangan bagian bawah landing sampai hero selesai dimuat & thread idle (atau pengguna mulai berinteraksi /
 * membuka tautan `#anchor`). Hero (LCP) tidak lagi berebut main thread dengan puluhan section scroll-driven.
 */
function useAfterHero() {
  const [ready, setReady] = useState(() => typeof window !== 'undefined' && (window.location.hash.length > 1 || isPreview()));
  useEffect(() => {
    if (ready) return;
    const go = () => setReady(true);
    let idle = 0;
    let t = 0;
    const arm = () => {
      if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(go, { timeout: 2500 });
      else t = window.setTimeout(go, 1200);
    };
    if (document.readyState === 'complete') arm();
    else window.addEventListener('load', arm, { once: true });
    const evs = ['pointerdown', 'keydown', 'wheel', 'touchmove', 'hashchange'] as const;
    evs.forEach((e) => window.addEventListener(e, go, { once: true, passive: true }));
    return () => {
      window.removeEventListener('load', arm);
      evs.forEach((e) => window.removeEventListener(e, go));
      if (idle) window.cancelIdleCallback(idle);
      clearTimeout(t);
    };
  }, [ready]);
  return ready;
}

export default function Landing() {
  const ready = useAfterHero();
  return (
    <div className="min-h-full overflow-x-clip bg-rave-ink text-rave-paper">
      <PublicNav />
      <main>
        <Block id="hero">
          <Hero />
        </Block>
        <Block id="band">
          <RaveBand />
        </Block>
        {ready && (
          <Suspense fallback={<div className="min-h-[60vh]" aria-hidden />}>
            <LandingSections Block={Block} />
          </Suspense>
        )}
      </main>
      {ready && (
        <Suspense fallback={null}>
          <LandingFooter />
        </Suspense>
      )}
    </div>
  );
}
