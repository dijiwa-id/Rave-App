import { Link, useSearchParams } from 'react-router-dom';
import { joinMeta, releaseYear } from '@/lib/releaseDate';
import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';
import type { ArtistSummary, Category, Episode, Paged, ReleaseSummary, Show, Track } from '@/lib/types';
import { trackToPlayable, usePlayer } from '@/stores/player';
import { DarkError, FanPage, MediaCard, PlayFab, Shelf, TrackTable } from '@/components/fan';
import { EmptyState, Skeleton } from '@/components/ui';
import { usePlayMedia } from '@/components/fan/usePlayMedia';
import { useModule } from '@/components/ModuleGate';
import { useDict } from '@/lib/i18n';
import { sized } from '@/lib/media';

interface SearchResult {
  artists: ArtistSummary[];
  tracks: Track[];
  releases: ReleaseSummary[];
  shows: Show[];
  episodes: Episode[];
}

/** Tile kategori berwarna (mockup Spotify 2). */
function CategoryTile({ c }: { c: Category }) {
  return (
    <Link to={c.href} className="relative block aspect-square overflow-hidden rounded-none p-4 transition hover:scale-[1.02]" style={{ background: c.color }}>
      <span className="text-2xl font-bold break-words text-white">{c.name}</span>
      {c.image_url && <img src={sized(c.image_url, 160)} alt="" className="absolute -right-4 -bottom-2 size-[45%] rotate-[25deg] rounded-none shadow-[0_2px_4px_rgba(0,0,0,0.2)]" loading="lazy" decoding="async" />}
    </Link>
  );
}

function Browse() {
  const q = useQuery({ queryKey: ['browse'], queryFn: () => api<Paged<Category>>('/v1/catalog/browse') });
  const podcasts = useModule('podcasts');
  const d = useDict('fan');
  return (
    <FanPage>
      <h1 className="mb-6 text-2xl font-bold">{d.search.browseAll}</h1>
      {q.isError && <DarkError error={q.error} retry={() => q.refetch()} />}
      <div className="@container">
      <div className="grid grid-cols-2 gap-6 @[520px]:grid-cols-3 @[760px]:grid-cols-4 @[1000px]:grid-cols-5">
        {q.isLoading && Array.from({ length: 10 }).map((_, i) => <Skeleton key={i} className="aspect-square" />)}
        {q.data?.data
          .filter((c) => podcasts || !c.href.startsWith('/app/podcasts'))
          .map((c) => (
            <CategoryTile key={c.id} c={c} />
          ))}
      </div>
      </div>
    </FanPage>
  );
}

function TopResult({ r }: { r: SearchResult }) {
  const d = useDict('fan');
  const play = usePlayMedia();
  const playQueue = usePlayer((s) => s.playQueue);
  const a = r.artists[0];
  const t = r.tracks[0];
  if (!a && !t) return null;
  const isArtist = !!a;
  const href = isArtist ? `/app/artist/${a.slug}` : `/app/track/${t.id}`;
  return (
    <div className="group relative rounded-none bg-rave-elevated p-5 transition hover:bg-rave-highlight">
      <img src={sized((isArtist ? a.image_url : t.release.cover_url) ?? '', 96)} alt="" decoding="async" width={96} height={96} className={`mb-5 size-24 object-cover shadow-xl rounded-none border-2 border-rave-ink`} />
      <p className="truncate text-3xl font-bold">
        <Link to={href} className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-rave-primary">
          {isArtist ? a.name : t.title}
        </Link>
      </p>
      <p className="mt-1 text-sm text-rave-muted">
        {isArtist ? d.shared.artist : t.artist.name} <span className="ml-2 rounded-none bg-black/40 px-3 py-1 text-xs font-bold text-white">{isArtist ? d.shared.artist : d.shared.song}</span>
      </p>
      <PlayFab
        playKey={isArtist ? `artist:${a.id}` : `track:${t.id}`}
        label={d.search.playTopResult}
        onClick={(e) => {
          e.stopPropagation();
          isArtist ? play({ id: a.id, kind: 'artist' }) : playQueue([trackToPlayable(t)]);
        }}
        className="absolute right-5 bottom-5 opacity-0 transition group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 aria-pressed:opacity-100 [@media(hover:none)]:opacity-100"
      />
    </div>
  );
}

function Results({ q }: { q: string }) {
  const res = useQuery({ queryKey: ['search', q], queryFn: () => api<SearchResult>('/v1/catalog/search', { query: { q } }), placeholderData: (p) => p });
  const play = usePlayMedia();
  const podcasts = useModule('podcasts');
  const d = useDict('fan');
  if (res.isError) return <DarkError error={res.error} retry={() => res.refetch()} />;
  // Modul podcast mati → hasil acara & episode tidak ditampilkan (rutenya juga ditutup).
  const r = res.data && !podcasts ? { ...res.data, shows: [], episodes: [] } : res.data;
  if (res.isLoading || !r)
    return (
      <FanPage>
        <Shelf title={d.search.searching} loading>
          {null}
        </Shelf>
      </FanPage>
    );
  const empty = !r.artists.length && !r.tracks.length && !r.releases.length && !r.shows.length && !r.episodes.length;
  if (empty) return <EmptyState title={d.search.noResults(q)} body={d.search.noResultsBody} />;
  return (
    <div className="@container pt-20 pb-12">
      <div className="grid gap-6 px-4 md:px-8 @[880px]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <section>
          <h2 className="mb-4 text-2xl font-bold">{d.search.topResult}</h2>
          <TopResult r={r} />
        </section>
        {r.tracks.length > 0 && (
          <section className="min-w-0">
            <h2 className="mb-4 text-2xl font-bold">{d.shared.song}</h2>
            <div className="-mx-4 md:-mx-8">
              <TrackTable tracks={r.tracks.slice(0, 4)} showAlbum={false} numbered={false} />
            </div>
          </section>
        )}
      </div>
      <div className="mt-10 px-4 md:px-8">
        {r.artists.length > 0 && (
          <Shelf title={d.shared.artist}>
            {r.artists.slice(0, 6).map((a) => (
              <MediaCard key={a.id} title={a.name} subtitle={d.shared.artist} image={a.image_url} href={`/app/artist/${a.slug}`} variant="artist" playKey={`artist:${a.id}`} onPlay={() => play({ id: a.id, kind: 'artist' })} />
            ))}
          </Shelf>
        )}
        {r.releases.length > 0 && (
          <Shelf title={d.search.albumsReleases}>
            {r.releases.slice(0, 6).map((a) => (
              <MediaCard key={a.id} title={a.title} subtitle={joinMeta(releaseYear(a.release_date), a.artist.name)} image={a.cover_url} href={`/app/album/${a.id}`} playKey={`release:${a.id}`} onPlay={() => play({ id: a.id, kind: 'release' })} />
            ))}
          </Shelf>
        )}
        {r.shows.length > 0 && (
          <Shelf title={d.search.podcastsStories}>
            {r.shows.slice(0, 6).map((s) => (
              <MediaCard key={s.id} title={s.title} subtitle={s.publisher} image={s.cover_url} href={`/app/show/${s.id}`} />
            ))}
          </Shelf>
        )}
        {r.episodes.length > 0 && (
          <Shelf title={d.search.episodes}>
            {r.episodes.slice(0, 6).map((e) => (
              <MediaCard key={e.id} title={e.title} subtitle={e.description} image={e.cover_url} href={`/app/episode/${e.id}`} />
            ))}
          </Shelf>
        )}
      </div>
    </div>
  );
}

export default function Search() {
  const [params] = useSearchParams();
  const q = params.get('q')?.trim();
  return q ? <Results q={q} /> : <Browse />;
}

