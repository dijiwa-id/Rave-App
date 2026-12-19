import type { Track } from '@/lib/types';

/** Bentuk minimum lagu yang dipakai kartu hero (sebagian dari `Track` katalog). */
export type HeroTrack = Pick<Track, 'id' | 'title' | 'duration_ms' | 'play_count' | 'artist' | 'release'>;

/**
 * Gabungkan lagu teratas beberapa artis populer menjadi daftar "sering diputar": urut play_count menurun,
 * tanpa duplikat, maksimal `limit`. Dipisah dari komponen agar bisa diuji murni.
 */
export function pickPopularTracks(lists: readonly (readonly HeroTrack[] | null | undefined)[], limit = 5): HeroTrack[] {
  const seen = new Set<string>();
  const all: HeroTrack[] = [];
  for (const l of lists) for (const t of l ?? []) if (!seen.has(t.id)) (seen.add(t.id), all.push(t));
  return all.sort((a, b) => b.play_count - a.play_count).slice(0, limit);
}

/** Konteks antrean kartu hero — membedakan antrean ini dari antrean halaman lain. */
export const HERO_CONTEXT = 'landing:hero';
