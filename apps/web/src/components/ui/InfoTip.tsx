import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';
import { useDict } from '@/lib/i18n';
import { cx } from './cx';

const MAX_W = 280;
const GAP = 8;
const EDGE = 8;

/**
 * Keterangan field sebagai popup: ikon ⓘ di samping label. Terbuka saat hover, fokus keyboard, atau ketuk/klik;
 * Esc & klik di luar menutup. Teks keterangan juga selalu ada sebagai teks sr-only (`descId`) agar kontrol form bisa
 * mengacunya lewat `aria-describedby` meski popup tertutup. Popup memakai posisi tetap & dijepit ke viewport.
 */
export function InfoTip({ label, children, descId, theme = 'light', className }: { label: string; children: ReactNode; descId?: string; theme?: 'light' | 'dark'; className?: string }) {
  const t = useDict('common').ui;
  const uid = useId();
  const tipId = `${uid}-tip`;
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const open = hover || focus || pinned;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const close = useCallback(() => {
    setHover(false);
    setFocus(false);
    setPinned(false);
  }, []);

  useLayoutEffect(() => {
    if (!open || !btn.current || !pop.current) return setPos(null);
    const b = btn.current.getBoundingClientRect();
    const p = pop.current.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    let left = b.left + b.width / 2 - p.width / 2;
    left = Math.max(EDGE, Math.min(left, vw - p.width - EDGE));
    // Di atas ikon bila muat, kalau tidak di bawah.
    const top = b.top - p.height - GAP >= EDGE ? b.top - p.height - GAP : b.bottom + GAP;
    setPos({ left, top });
  }, [open, children]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (close(), btn.current?.blur());
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!btn.current?.contains(n) && !pop.current?.contains(n)) close();
    };
    const onMove = () => setPos(null);
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, close]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const dark = theme === 'dark';
  return (
    <span className={cx('relative inline-flex align-middle', className)}>
      <button
        ref={btn}
        type="button"
        aria-label={t.infoTip(label)}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onMouseEnter={() => (clearTimeout(timer.current), setHover(true))}
        onMouseLeave={() => (timer.current = setTimeout(() => setHover(false), 120))}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setPinned((v) => !v);
        }}
        // Area sentuh 24px tanpa menggeser tata letak (ikon 16px, margin negatif).
        className={cx('-my-1 grid size-6 shrink-0 place-items-center rounded-full transition focus-visible:outline-2 focus-visible:outline-offset-1', dark ? 'text-rave-muted hover:text-white focus-visible:outline-white' : 'text-b2b-muted hover:text-b2b-ink focus-visible:outline-b2b-ink')}
      >
        <Info className="size-4" aria-hidden />
      </button>
      {descId && (
        <span id={descId} className="sr-only">
          {children}
        </span>
      )}
      {open &&
        createPortal(
          <span
            ref={pop}
            id={tipId}
            role="tooltip"
            onMouseEnter={() => (clearTimeout(timer.current), setHover(true))}
            onMouseLeave={() => setHover(false)}
            style={{ position: 'fixed', left: pos?.left ?? 0, top: pos?.top ?? 0, maxWidth: MAX_W, visibility: pos ? 'visible' : 'hidden' }}
            className={cx('z-[1000] block w-max border-2 px-3 py-2 text-left text-xs leading-relaxed font-normal normal-case tracking-normal shadow-[3px_3px_0_rgba(0,0,0,.35)]', dark ? 'border-white/30 bg-[#1b1b1f] text-white' : 'border-b2b-ink bg-b2b-card text-b2b-ink')}
          >
            {children}
          </span>,
          document.body,
        )}
    </span>
  );
}
