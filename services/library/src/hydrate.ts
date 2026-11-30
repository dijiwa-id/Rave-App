import { callService } from '@rave/service-kit';

export interface Track {
  id: string;
  title: string;
  duration_ms: number;
  explicit: boolean;
  isrc: string | null;
  track_number: number;
  play_count: number;
  has_lyrics: boolean;
  artist: { id: string; name: string; slug: string };
  release: { id: string; title: string; cover_url: string | null };
  unavailable?: boolean;
}

const cache = new Map<string, { t: Track; at: number }>();
const TTL = 60_000;
const MAX_ENTRIES = 20_000;

/** Batasi memori cache: buang entri kedaluwarsa; bila masih penuh, kosongkan. */
function prune(now: number) {
  if (cache.size < MAX_ENTRIES) return;
  for (const [k, v] of cache) if (now - v.at >= TTL) cache.delete(k);
  if (cache.size >= MAX_ENTRIES) cache.clear();
}

/** Stub bila katalog tak terjangkau / lagu ditarik, supaya item tetap tampil (graceful degradation). */
function stub(id: string): Track {
  return {
    id,
    title: 'Lagu tidak tersedia',
    duration_ms: 0,
    explicit: false,
    isrc: null,
    track_number: 0,
    play_count: 0,
    has_lyrics: false,
    artist: { id: '', name: '—', slug: '' },
    release: { id: '', title: '', cover_url: null },
    unavailable: true,
  };
}

/** Hidrasi metadata lagu dari catalog-service (batch ≤ 100 per panggilan, cache 60 dtk). */
export async function hydrateTracks(ids: string[], log?: { warn: (o: object, m: string) => void }): Promise<Map<string, Track>> {
  const out = new Map<string, Track>();
  const now = Date.now();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const c = cache.get(id);
    if (c && now - c.at < TTL) out.set(id, c.t);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    try {
      const r = await callService<{ data: Track[] }>('library', 'catalog', `/v1/catalog/tracks?ids=${chunk.join(',')}`);
      prune(now);
      for (const t of r.data ?? []) {
        out.set(t.id, t);
        cache.set(t.id, { t, at: now });
      }
    } catch (e: any) {
      log?.warn({ err: e?.message }, 'hidrasi catalog gagal — memakai stub');
    }
  }
  for (const id of ids) if (!out.has(id)) out.set(id, stub(id));
  return out;
}

/**
 * Lagu yang benar-benar tayang di katalog (rilis LIVE) — untuk MENULIS ke library (like, item playlist).
 * Beda dengan `hydrateTracks`: katalog gagal → galat 502/504 dilempar (fail closed), tanpa stub, sehingga track_id
 * acak atau lagu DRAFT/REJECTED/TAKEN_DOWN tidak tersimpan. Memakai cache hidrasi yang sama (hit < 60 dtk → tanpa
 * panggilan) dan batch 100 per panggilan untuk penambahan banyak item.
 */
export async function liveTracks(ids: string[]): Promise<Map<string, Track>> {
  const out = new Map<string, Track>();
  const now = Date.now();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const c = cache.get(id);
    if (c && now - c.at < TTL) out.set(id, c.t);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const r = await callService<{ data: Track[] }>('library', 'catalog', `/v1/catalog/tracks?ids=${chunk.join(',')}`);
    prune(now);
    for (const t of r.data ?? []) {
      out.set(t.id, t);
      cache.set(t.id, { t, at: now });
    }
  }
  return out;
}

/** ID yang tidak tayang di katalog (urutan permintaan, tanpa duplikat). */
export async function unavailableTracks(ids: string[]): Promise<string[]> {
  const live = await liveTracks(ids);
  return [...new Set(ids)].filter((id) => !live.has(id));
}

/** Artis ada di katalog? 404 dari catalog → false; galat lain (catalog tak terjangkau) dilempar. */
export async function artistExists(id: string): Promise<boolean> {
  try {
    await callService('library', 'catalog', `/internal/artists/${id}`);
    return true;
  } catch (e: any) {
    if (e?.status === 404) return false;
    throw e;
  }
}

/** Rilis tayang di katalog? (rilis DRAFT/REJECTED/TAKEN_DOWN → false) */
export async function releaseLive(id: string): Promise<boolean> {
  const r = await callService<{ data: { id: string }[] }>('library', 'catalog', `/v1/catalog/releases?ids=${id}`);
  return (r.data ?? []).some((x) => x.id === id);
}
