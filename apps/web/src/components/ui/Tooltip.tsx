import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { placeTip } from './tipPlacement';
import { cx } from './cx';

/** Jeda sebelum tooltip muncul (ms) — seragam di semua dasbor. */
export const TOOLTIP_DELAY = 300;
const ACTION = 'button, a[href], [role="button"], [role="tab"], summary';

/** Teks tooltip untuk sebuah elemen: aria-label tombol/tautan tanpa teks tampak, atau isi penuh teks yang terpotong (.truncate). */
export function tooltipText(el: Element | null): { text: string; anchor: Element } | null {
  if (!el || el.closest('[data-no-tooltip], [role="tooltip"]')) return null;
  const act = el.closest(ACTION);
  if (act && !act.hasAttribute('data-infotip')) {
    const label = act.getAttribute('aria-label')?.trim();
    const visible = (act.textContent ?? '').replace(/\s+/g, '');
    if (label && !visible) return { text: label, anchor: act };
    if (act.hasAttribute('data-tooltip')) return { text: act.getAttribute('data-tooltip')!, anchor: act };
  }
  const tr = el.closest('.truncate');
  if (tr && tr.scrollWidth > tr.clientWidth + 1) {
    const text = (tr.textContent ?? '').trim();
    if (text) return { text, anchor: tr };
  }
  return null;
}

/**
 * Tooltip global untuk dasbor: satu host (pendelegasi event) menampilkan label tombol/tautan ikon-saja dan teks terpotong.
 * Muncul saat hover mouse atau fokus keyboard setelah ±300 ms; TIDAK muncul saat ketuk di layar sentuh (ketukan menjalankan aksi).
 * Esc/scroll/klik menyembunyikan. Tanpa animasi (aman untuk prefers-reduced-motion).
 */
export function TooltipHost({ enabled = true, theme = 'light' }: { enabled?: boolean; theme?: 'light' | 'dark' }) {
  const [tip, setTip] = useState<{ text: string; rect: DOMRect } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const current = useRef<Element | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const hide = () => {
      clearTimeout(timer.current);
      current.current = null;
      setTip(null);
      setPos(null);
    };
    const schedule = (target: EventTarget | null, delay = TOOLTIP_DELAY) => {
      const hit = target instanceof Element ? tooltipText(target) : null;
      if (!hit) return hide();
      if (current.current === hit.anchor) return;
      // Hindari dobel dengan tooltip bawaan browser: nama aksesibel sudah dari aria-label.
      if (hit.anchor.hasAttribute('title') && hit.anchor.hasAttribute('aria-label')) hit.anchor.removeAttribute('title');
      hide();
      current.current = hit.anchor;
      timer.current = setTimeout(() => setTip({ text: hit.text, rect: hit.anchor.getBoundingClientRect() }), delay);
    };
    const over = (e: PointerEvent) => e.pointerType !== 'touch' && schedule(e.target);
    const focus = (e: FocusEvent) => e.target instanceof Element && e.target.matches(':focus-visible') && schedule(e.target);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && hide();
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', hide, true);
    return () => {
      hide();
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', hide, true);
    };
  }, [enabled]);

  // Keluar dari jangkar (pointerout ke elemen lain) ditangani 'pointerover' berikutnya; keluar dari jendela:
  useEffect(() => {
    if (!tip) return;
    const gone = (e: PointerEvent) => {
      const a = current.current;
      if (a && e.target instanceof Node && !a.contains(e.target as Node)) {
        current.current = null;
        setTip(null);
        setPos(null);
      }
    };
    document.addEventListener('pointerover', gone);
    return () => document.removeEventListener('pointerover', gone);
  }, [tip]);

  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const s = ref.current.getBoundingClientRect();
    setPos(placeTip(tip.rect, s, document.documentElement.clientWidth));
  }, [tip]);

  if (!enabled || !tip) return null;
  const dark = theme === 'dark';
  return createPortal(
    <span
      ref={ref}
      role="tooltip"
      style={{ position: 'fixed', left: pos?.left ?? 0, top: pos?.top ?? 0, maxWidth: 280, visibility: pos ? 'visible' : 'hidden', pointerEvents: 'none' }}
      className={cx('z-[1000] block w-max border-2 px-2.5 py-1.5 text-xs font-semibold leading-snug break-words shadow-[3px_3px_0_rgba(0,0,0,.35)]', dark ? 'border-white/30 bg-[#1b1b1f] text-white' : 'border-b2b-ink bg-b2b-card text-b2b-ink')}
    >
      {tip.text}
    </span>,
    document.body,
  );
}
