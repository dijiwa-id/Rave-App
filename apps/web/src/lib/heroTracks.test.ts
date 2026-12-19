import { describe, expect, it } from 'vitest';
import { pickPopularTracks, type HeroTrack } from './heroTracks';

const t = (id: string, play_count: number): HeroTrack => ({
  id, title: id, duration_ms: 1000, play_count,
  artist: { id: 'a', name: 'A', slug: 'a' }, release: { id: 'r', title: 'R', cover_url: null },
});

describe('pickPopularTracks', () => {
  it('urut play_count menurun, tanpa duplikat, dibatasi', () => {
    const r = pickPopularTracks([[t('a', 5), t('b', 50)], [t('b', 50), t('c', 20), t('d', 1)]], 3);
    expect(r.map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });
  it('toleran daftar kosong/null', () => {
    expect(pickPopularTracks([null, undefined, []])).toEqual([]);
  });
});
