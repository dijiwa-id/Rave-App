import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { useAuth } from '@/stores/auth';
import type { PlatformConfig } from '@/lib/types';
import defaultIcon from '@/assets/brand/rave-icon.svg';
import defaultLogo from '@/assets/brand/rave-logo-dark.webp';
// Berkas identik dengan public/rave-logo.webp yang sudah diunduh loader boot (index.html) → satu URL, satu unduhan (cache sama).
const defaultLogoDark = '/rave-logo.webp';

/**
 * Logo resmi RAVE yang dibundel aplikasi (dipakai bila Super Admin tidak mengunggah logo lain).
 * `logo` = untuk latar terang (huruf ink + piringan ungu); `logoDark` = untuk latar gelap (huruf paper + piringan hitam).
 */
export const DEFAULT_BRAND = { logo: defaultLogo, logoDark: defaultLogoDark, icon: defaultIcon } as const;

/**
 * Konfigurasi publik platform (`GET /v1/platform/config`): banner, maintenance, modul, preview.
 * Tanpa login; gagal = diam (null) agar aplikasi tetap jalan bila service platform mati.
 */
export function usePlatformConfig() {
  const q = useQuery({
    queryKey: ['platform-config'],
    queryFn: () => api<PlatformConfig>('/v1/platform/config', { auth: false }).catch(() => null),
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });
  return q.data ?? null;
}

/** Baca satu kunci publik dengan fallback (mis. `setting(cfg, 'modules.podcasts', true)`). */
export function setting<T>(cfg: PlatformConfig | null, key: string, fallback: T): T {
  const v = cfg?.settings?.[key];
  return v === undefined || v === null ? fallback : (v as T);
}

/** Geser posisi lagu (maju/mundur): Premium selalu; Gratis/anonim hanya bila `streaming.free_seek_enabled` aktif. */
export const canSeek = (premium: boolean | undefined, cfg: PlatformConfig | null) => !!premium || setting<boolean>(cfg, 'streaming.free_seek_enabled', false) === true;
/** Versi non-hook untuk store pemutar (pintasan keyboard, media session, klik lirik). */
export const canSeekNow = () => canSeek(useAuth.getState().user?.premium, queryClient.getQueryData<PlatformConfig | null>(['platform-config']) ?? null);
export function useCanSeek() {
  const cfg = usePlatformConfig();
  const premium = useAuth((s) => s.user?.premium);
  return canSeek(premium, cfg);
}

/**
 * Branding efektif: unggahan Super Admin (`branding.*`) bila ada, selain itu logo resmi RAVE bawaan aplikasi
 * (src/assets/brand — wordmark RAVE dengan piringan hitam + ikon stiker).
 */
export function useBranding() {
  const cfg = usePlatformConfig();
  const logo = setting<string>(cfg, 'branding.logo_url', '') || null;
  const logoDark = setting<string>(cfg, 'branding.logo_dark_url', '') || null;
  return {
    name: setting<string>(cfg, 'general.platform_name', 'RAVE'),
    /** Logo untuk latar terang. */
    logo: logo ?? DEFAULT_BRAND.logo,
    /** Logo untuk latar gelap (fallback: unggahan logo terang, lalu bawaan gelap). */
    logoDark: logoDark ?? logo ?? DEFAULT_BRAND.logoDark,
    icon: setting<string>(cfg, 'branding.icon_url', '') || DEFAULT_BRAND.icon,
    /** true bila memakai logo bawaan (tidak ada unggahan). */
    isDefault: !logo && !logoDark,
    /** Font primer terpilih (`branding.primary_font`): 'primary1' = Staatliches, 'primary2' = Rubik Dirt. */
    primaryFont: setting<string>(cfg, 'branding.primary_font', 'primary1'),
  };
}
