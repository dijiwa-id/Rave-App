import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import CountUp from '@/components/reactbits/CountUp';
import { api, fmt } from '@/lib/api';
import type { ArtistAnalytics, BookingSummary, Release, RoyaltyOverview, Wallet } from '@/lib/types';
import { Badge, Button, Card, Notice, PageHeader } from '@/components/ui';
import { BookingStatusBadge, greeting, QueryState, useCurrentArtist, useReleaseTypeLabel } from '@/components/b2b/common';
import { Sparkline } from '@/components/b2b/charts';
import { DashboardSkeleton } from '@/components/b2b/DashboardSkeleton';
import { decideAlertPlacement } from '@/lib/dashboardGate';
import { PendingSplits, usePendingSplits } from '@/components/b2b/PendingSplits';
import { ReleaseStatusBadge } from './Releases';
import { useDict } from '@/lib/i18n';
import { Img } from '@/components/ui/Img';

const ACTIVE = ['INQUIRY', 'NEGOTIATING', 'AGREED', 'CONTRACT_SENT', 'SIGNED', 'BOOKED', 'BOOKED_AND_SECURED', 'AT_RISK', 'SHOW_DAY'];

function Tile({ label, value, prefix, hint, spark }: { label: string; value: number | undefined; prefix?: string; hint?: string; spark?: number[] }) {
  return (
    <div className="b2b-surface b2b-accent-top min-w-0 rounded-none border border-b2b-line p-4 pt-5">
      <p className="min-h-[2.75em] text-[12px] leading-snug font-bold text-b2b-muted line-clamp-2">{label}</p>
      <p className="mt-2 truncate text-[clamp(1.4rem,2.6vw,1.85rem)] leading-none font-extrabold tracking-tight text-b2b-ink tabular-nums">
        {prefix}
        {value == null ? '—' : <CountUp to={value} separator="." duration={1.2} />}
      </p>
      {hint && <p className="mt-1 truncate text-xs text-b2b-muted">{hint}</p>}
      {spark && <Sparkline values={spark} className="mt-3" />}
    </div>
  );
}

/** Peringatan royalti ditahan (split belum disetujui, SPLIT_PENDING). Cache dibagi dengan halaman Royalti (`['royalty', orgId]`). */
function useHeldRoyalty(partyId: string) {
  return useQuery({ queryKey: ['royalty', partyId], queryFn: () => api<RoyaltyOverview>('/v1/royalty/statements', { query: { party_id: partyId } }), retry: false, staleTime: 5 * 60_000 });
}

function HeldRoyaltyAlert({ q, className }: { q: { data?: RoyaltyOverview }; className?: string }) {
  const b2b = useDict('b2b');
  const t = b2b.royalty;
  const tr = b2b.studio.release;
  const held = q.data?.held_tracks ?? [];
  const tracks = new Set(held.map((h) => h.track_id)).size;
  if (!tracks) return null;
  const allSplit = held.every((h) => h.held_reason === 'SPLIT_PENDING');
  return (
    <Notice
      className={className}
      icon={<AlertTriangle />}
      title={allSplit || !q.data!.summary.held ? t.heldTitleCount(tracks) : t.heldTitle(fmt.idr(q.data!.summary.held), tracks)}
      action={
        <Link to="/studio/royalty" className="inline-flex items-center text-sm font-bold underline underline-offset-4">
          {tr.royaltyHeldLink}
        </Link>
      }
    >
      {t.heldBody}
    </Notice>
  );
}

// Dipasang ulang per artis: gerbang kerangka/penempatan peringatan dimulai lagi saat organisasi artis berganti.
export default function StudioDashboard() {
  const artist = useCurrentArtist()!;
  return <DashboardBody key={artist.artist_id} />;
}

function DashboardBody() {
  const artist = useCurrentArtist()!;
  const aid = artist.artist_id!;
  const analytics = useQuery({ queryKey: ['analytics', aid, 28], queryFn: () => api<ArtistAnalytics>(`/v1/analytics/artists/${aid}/summary`, { query: { days: 28 } }) });
  const bookings = useQuery({ queryKey: ['bookings', 'artist', aid, undefined, ''], queryFn: () => api<{ data: BookingSummary[] }>('/v1/booking/bookings', { query: { side: 'artist', artist_id: aid } }) });
  const releases = useQuery({ queryKey: ['studio-releases', aid], queryFn: () => api<{ data: Release[] }>(`/v1/studio/artists/${aid}/releases`) });
  const wallet = useQuery({ queryKey: ['wallet', artist.id], queryFn: () => api<Wallet>(`/v1/finance/wallets/${artist.id}`), retry: false });
  const held = useHeldRoyalty(artist.id);
  const splits = usePendingSplits();

  // Tunggu data inti + peringatan, lalu render sekaligus: peringatan tidak menyisip di atas grid dan menggeser tata letak.
  // Peringatan yang datang terlambat (>1,5 dtk) ditaruh di bawah grid supaya konten yang sudah dibaca tidak bergeser.
  const start = useRef(Date.now());
  const [, tick] = useState(0);
  const settled = (q: { isLoading: boolean }) => !q.isLoading;
  const coreSettled = [analytics, bookings, releases, wallet].every(settled);
  const alertsSettled = settled(held) && settled(splits);
  const [placement, setPlacement] = useState<'top' | 'bottom' | null>(null);
  const next = placement ?? decideAlertPlacement({ coreSettled, alertsSettled, elapsedMs: Date.now() - start.current });
  if (placement === null && next !== null) setPlacement(next);
  useEffect(() => {
    if (placement !== null) return;
    const id = setTimeout(() => tick((n) => n + 1), 250);
    return () => clearTimeout(id);
  });

  const active = bookings.data?.data.filter((b) => ACTIVE.includes(b.status)) ?? [];
  const inquiries = active.filter((b) => b.status === 'INQUIRY').length;
  // Booking aktif (perlu respons/berjalan) tampil sebelum riwayat.
  const latest = [...(bookings.data?.data ?? [])].map((b, i) => ({ b, i })).sort((x, y) => Number(!ACTIVE.includes(x.b.status)) - Number(!ACTIVE.includes(y.b.status)) || x.i - y.i).map((x) => x.b);
  const t = useDict('b2b').studio.dashboard;
  const typeLabel = useReleaseTypeLabel();

  if (next === null) return <DashboardSkeleton />;
  const alerts = (cls: string) => (
    <>
      <HeldRoyaltyAlert q={held} className={cls} />
      <PendingSplits className={cls} />
    </>
  );

  return (
    <div>
      <PageHeader
        title={`${greeting()}, ${artist.name}`}
        subtitle={t.subtitle}
        actions={
          <Link to="/studio/releases/new">
            <Button variant="ink">{t.newRelease}</Button>
          </Link>
        }
      />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Tile label={t.listeners} value={analytics.data?.listeners} hint={t.listenersHint} spark={analytics.data?.daily.map((d) => d.listeners)} />
        <Tile label={t.streams} value={analytics.data?.streams} hint={t.streamsHint} spark={analytics.data?.daily.map((d) => d.streams)} />
        <Tile label={t.activeBookings} value={bookings.data ? active.length : undefined} hint={t.newInquiries(inquiries)} />
        <Tile label={t.walletBalance} prefix="Rp " value={wallet.data?.balances.total} hint={t.withdrawable} />
      </div>

      {next === 'top' && alerts('mt-6')}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card title={t.latestBookings} action={<Link to="/studio/bookings" className="text-sm font-bold text-b2b-muted hover:text-b2b-ink">{t.all}</Link>}>
          <QueryState q={bookings} empty={!latest.length ? <p className="text-sm text-b2b-muted">{t.noBookings}</p> : undefined}>
            <ul className="divide-y divide-b2b-line">
              {latest.slice(0, 5).map((b) => (
                <li key={b.id}>
                  <Link to={`/studio/bookings/${b.id}`} className="flex items-center justify-between gap-3 py-2.5 hover:opacity-80">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold">{b.event_name || b.promotor_org.name}</p>
                      <p className="text-xs text-b2b-muted">
                        {b.promotor_org.name} · {fmt.date(b.event_date)} · {b.city}
                      </p>
                    </div>
                    <BookingStatusBadge status={b.status} />
                  </Link>
                </li>
              ))}
            </ul>
          </QueryState>
        </Card>
        <Card title={t.latestReleases} action={<Link to="/studio/releases" className="text-sm font-bold text-b2b-muted hover:text-b2b-ink">{t.all}</Link>}>
          {/* Tidak lagi menulis "belum ada rilis" selama data masih dimuat atau gagal dimuat. */}
          <QueryState q={releases} empty={!releases.data?.data.length ? <p className="text-sm text-b2b-muted">{t.noReleases}</p> : undefined}>
            <ul className="divide-y divide-b2b-line">
              {(releases.data?.data ?? []).slice(0, 5).map((r) => (
                <li key={r.id} className="flex items-center gap-3 py-2.5">
                  {r.cover_url ? <Img src={r.cover_url} alt="" width={40} height={40} variant={40} className="size-10 rounded-none object-cover" /> : <div className="size-10 rounded-none bg-b2b-bg" />}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-bold">{r.title}</p>
                    <p className="text-xs text-b2b-muted">
                      {typeLabel(r.type)} · {fmt.date(r.release_date)}
                    </p>
                  </div>
                  <ReleaseStatusBadge status={r.status} />
                </li>
              ))}
            </ul>
          </QueryState>
        </Card>
        {analytics.data && (
          <Card title={t.topCities}>
            <div className="flex flex-wrap gap-2">
              {analytics.data.top_cities.slice(0, 6).map((c) => (
                <Badge key={c.city}>
                  {c.city} · {fmt.compact(c.listeners)}
                </Badge>
              ))}
            </div>
            <p className="mt-3 text-xs text-b2b-muted">{t.topCitiesNote}</p>
          </Card>
        )}
      </div>
      {next === 'bottom' && alerts('mt-6')}
    </div>
  );
}
