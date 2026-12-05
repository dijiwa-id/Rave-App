import { useEffect } from 'react';
import { setting, usePlatformConfig } from '@/lib/platform';

/** Judul tab per halaman publik: "<judul> — <nama platform>" (general.platform_name), dipulihkan saat halaman ditinggalkan. */
export function usePageTitle(title: string) {
  const cfg = usePlatformConfig();
  const brand = setting<string>(cfg, 'general.platform_name', 'RAVE') || 'RAVE';
  useEffect(() => {
    const prev = document.title;
    document.title = `${title} — ${brand}`;
    return () => {
      document.title = prev;
    };
  }, [title, brand]);
}
