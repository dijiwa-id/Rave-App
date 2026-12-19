import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { cx } from './cx';

/**
 * Tab bersama dasbor (#117): role tablist/tab/tabpanel, aria-controls/labelledby, roving tabindex
 * (panah kiri/kanan, Home/End), panel lazy (+ `keepMounted` agar draf form tak hilang), bilah bergulir
 * horizontal di layar sempit. State URL lewat `useTabParam`.
 */

export interface TabDef {
  /** Nilai unik (juga nilai `?tab=`). */
  id: string;
  label: ReactNode;
  /** Hitungan/penanda kecil di samping label (0/undefined tidak ditampilkan). */
  badge?: number | string;
  /** Tetap dirender (disembunyikan) setelah pernah dibuka — untuk panel berisi form berdraf. */
  keepMounted?: boolean;
  /** Dirender hanya saat aktif (atau pernah aktif bila keepMounted). */
  render: () => ReactNode;
}

/** Indeks tab tujuan untuk satu tombol keyboard; null bila tombol tak relevan. Fungsi murni (diuji). */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Nilai tab yang valid: tak dikenal/kosong → default. */
export function resolveTab<T extends string>(raw: string | null | undefined, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(raw ?? '') ? (raw as T) : fallback;
}

/**
 * Tab aktif disimpan di query string (`?tab=`), parameter lain dipertahankan. Berpindah tab = *push* sehingga
 * Back/Forward browser pindah tab. `extra` mengubah parameter lain sekaligus (null = hapus).
 */
/** Opsi navigasi saat tab berganti: keyboard (panah/Home/End) mengganti entri history, klik/Enter/Space menambah. */
export interface TabChangeOpts {
  replace?: boolean;
}
export const tabChangeOpts = (source: 'keyboard' | 'pointer'): TabChangeOpts => ({ replace: source === 'keyboard' });

export function useTabParam<T extends string>(name: string, allowed: readonly T[], fallback: T) {
  const [params, setParams] = useSearchParams();
  // Pindah tab mempertahankan `state` navigasi (mis. asal daftar di halaman detail).
  const { state } = useLocation();
  const value = resolveTab(params.get(name), allowed, fallback);
  const set = useCallback(
    (next: T, extra?: Record<string, string | null>, opts?: TabChangeOpts) =>
      setParams((p) => {
        const q = new URLSearchParams(p);
        if (next === fallback) q.delete(name);
        else q.set(name, next);
        for (const [k, v] of Object.entries(extra ?? {})) {
          if (v === null) q.delete(k);
          else q.set(k, v);
        }
        return q;
      }, { replace: opts?.replace, state }),
    [name, fallback, setParams, state],
  );
  return [value, set] as const;
}

/**
 * `tone="fan"`: warna untuk latar gelap aplikasi dengar (token b2b-* hanya terpetakan di dasbor B2B).
 * `showAll`: bilah disembunyikan dan semua panel tampil sekaligus (mis. hasil pencarian lintas tab);
 * panel keepMounted yang sudah dibuka tetap terpasang sehingga draf tidak hilang.
 */
export function Tabs({ tabs, value, onChange, label, className, tone = 'default', showAll = false }: { tabs: TabDef[]; value: string; onChange: (id: string, opts?: TabChangeOpts) => void; label: string; className?: string; tone?: 'default' | 'fan'; showAll?: boolean }) {
  const fan = tone === 'fan';
  const uid = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [seen, setSeen] = useState<Record<string, true>>({ [value]: true });
  const active = Math.max(0, tabs.findIndex((t) => t.id === value));
  const activeId = tabs[active]?.id;
  useEffect(() => {
    if (activeId) setSeen((s) => (s[activeId] ? s : { ...s, [activeId]: true }));
  }, [activeId]);
  // Tab aktif selalu terlihat di bilah yang bergulir (ponsel / tautan langsung ?tab=).
  useEffect(() => {
    refs.current[active]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = nextTabIndex(e.key, active, tabs.length);
    if (to === null) return;
    e.preventDefault();
    onChange(tabs[to]!.id, tabChangeOpts('keyboard'));
    refs.current[to]?.focus();
  };
  const tabId = (id: string) => `${uid}-tab-${id}`;
  const panelId = (id: string) => `${uid}-panel-${id}`;

  return (
    <div className={className}>
      <div hidden={showAll} className="-mx-4 mb-5 overflow-x-auto overscroll-x-contain px-4 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden">
        <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className={cx('flex min-w-max gap-1 border-b-2', fan ? 'border-white/15' : 'border-b2b-line')}>
          {tabs.map((t, i) => {
            const on = i === active;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                id={tabId(t.id)}
                type="button"
                role="tab"
                aria-selected={on}
                aria-controls={panelId(t.id)}
                tabIndex={on ? 0 : -1}
                onClick={() => onChange(t.id)}
                className={cx(
                  '-mb-0.5 inline-flex min-h-11 items-center gap-2 border-b-2 px-4 py-2 text-sm font-bold whitespace-nowrap transition focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-b2b-ink',
                  fan && 'focus-visible:outline-rave-primary',
                  fan
                    ? on
                      ? 'border-rave-primary text-white'
                      : 'border-transparent text-rave-muted hover:text-white'
                    : on
                      ? 'border-b2b-ink text-b2b-ink'
                      : 'border-transparent text-b2b-muted hover:text-b2b-ink',
                )}
              >
                {t.label}
                {t.badge !== undefined && t.badge !== 0 && t.badge !== '' && (
                  <span className={cx('min-w-5 px-1.5 text-center text-[11px] leading-5 font-bold tabular-nums', fan ? (on ? 'bg-rave-primary text-rave-on-primary' : 'bg-white/10 text-rave-muted') : on ? 'bg-b2b-ink text-b2b-on-ink' : 'bg-b2b-ink/10 text-b2b-muted')}>{t.badge}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      {tabs.map((t, i) => {
        const on = i === active;
        const shown = on || showAll;
        const mounted = shown || (t.keepMounted && seen[t.id]);
        return (
          <div key={t.id} role="tabpanel" id={panelId(t.id)} aria-labelledby={tabId(t.id)} hidden={!shown} tabIndex={on && !showAll ? 0 : undefined} className={cx('min-w-0 focus-visible:outline-2 focus-visible:outline-offset-4', fan ? 'focus-visible:outline-rave-primary' : 'focus-visible:outline-b2b-ink')}>
            {mounted ? t.render() : null}
          </div>
        );
      })}
    </div>
  );
}
