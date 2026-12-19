import { Component, lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Activity, AlertTriangle, ArrowRight, Info, ListChecks, RefreshCw, Scale, ShieldCheck } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { Badge, Button, Card, cx, ErrorState, PageHeader, Tabs, useTabParam, type TabDef } from '@/components/ui';
import { Table } from '@/components/b2b/common';
import { BarList, LineChart } from '@/components/b2b/charts';
import {
  HEAT_GRADIENTS, INSIGHT_RANGES, INSIGHTS_K_MIN, cityLabel, cityRows, definitionFor, fillPercent, gradientCss, kpiKind, kpiText, legendStops, maskedCount, rateText, splitCells, toPoints, validHeat,
  type DemoGroup, type InsightRange, type InsightsAnalytics, type InsightsDemographics, type InsightsSummary,
} from '@/lib/insights';
import type { MapLayer } from '@/components/b2b/InsightsMap';

/**
 * Beranda Super Admin (#120 B3): Ringkasan | Demografi | Analitik. Semua angka agregat dari
 * `/v1/admin/platform/insights/*`; nilai `null` = di bawah ambang k ("<10") atau service sumber gagal ("—").
 * Peta (Leaflet + leaflet.heat) dimuat lazy hanya di tab Demografi.
 */
const InsightsMap = lazy(() => import('@/components/b2b/InsightsMap'));

const TABS = ['summary', 'demographics', 'analytics'] as const;
type Tab = (typeof TABS)[number];
const BASE = '/v1/admin/platform/insights';
const STALE = 60_000; // server menyimpan cache 10 menit; UI tak perlu menanyakan tiap pindah tab.

export function AdminInsights() {
  const t = useDict('insights');
  const [tab, setTab] = useTabParam<Tab>('tab', TABS, 'summary');
  const [range, setRange] = useTabParam<InsightRange>('range', INSIGHT_RANGES, '30d');
  const tabs: TabDef[] = [
    { id: 'summary', label: t.tabs.summary, render: () => <SummaryTab range={range} /> },
    { id: 'demographics', label: t.tabs.demographics, render: () => <DemographicsTab /> },
    { id: 'analytics', label: t.tabs.analytics, render: () => <AnalyticsTab range={range} /> },
  ];
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        // Demografi = potret saat ini (tidak bergantung rentang) → pemilih rentang disembunyikan di sana.
        actions={tab !== 'demographics' ? <RangePicker value={range} onChange={(r) => setRange(r)} /> : undefined}
      />
      <Tabs tabs={tabs} value={tab} onChange={(id, opts) => setTab(id as Tab, undefined, opts)} label={t.tabsLabel} />
    </div>
  );
}
export default AdminInsights;

function RangePicker({ value, onChange }: { value: InsightRange; onChange: (r: InsightRange) => void }) {
  const t = useDict('insights');
  return (
    <div role="group" aria-label={t.range.label} className="flex">
      {INSIGHT_RANGES.map((r) => (
        <button
          key={r}
          type="button"
          aria-pressed={r === value}
          onClick={() => onChange(r)}
          className={cx(
            'min-h-11 min-w-16 border-2 border-b2b-ink px-3 font-label text-xs font-bold tracking-[0.08em] uppercase transition first:border-r-0 last:border-l-0 [&:not(:first-child):not(:last-child)]:border-x-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink',
            r === value ? 'bg-b2b-ink text-b2b-on-ink' : 'bg-b2b-card text-b2b-ink hover:bg-b2b-ink/5',
          )}
        >
          {t.range[r]}
        </button>
      ))}
    </div>
  );
}

// ---------------- Potongan bersama ----------------
function Partial({ services }: { services: string[] }) {
  const t = useDict('insights');
  if (!services.length) return null;
  return (
    <div role="status" className="mb-4 flex items-start gap-3 border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-b2b-ink">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
      <p>
        <span className="font-bold">{t.partialTitle}. </span>
        <span className="text-b2b-muted">{t.partialBody(services.join(', '))}</span>
      </p>
    </div>
  );
}

function Skel({ n = 4, h = 'h-28' }: { n?: number; h?: string }) {
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" aria-hidden>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className={cx('animate-pulse bg-b2b-ink/10', h)} />
      ))}
    </div>
  );
}

/** Pembungkus 4-state: memuat (skeleton) / galat (+coba lagi) / sukses. `children` menerima data. */
function Load<T extends { generated_at: string; partial: string[] }>({
  q,
  skeleton,
  children,
}: {
  q: { data?: T; error: unknown; isPending: boolean; isFetching: boolean; refetch: () => unknown };
  skeleton: ReactNode;
  children: (d: T) => ReactNode;
}) {
  const t = useDict('insights');
  if (q.isPending) return <div aria-busy="true">{skeleton}</div>;
  if (!q.data) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  return (
    <div aria-busy={q.isFetching} className={cx('transition-opacity', q.isFetching && 'opacity-70')}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-b2b-muted tabular-nums">{t.updated(fmt.dateTime(q.data.generated_at))}</p>
        <Button variant="outline-ink" size="sm" icon={<RefreshCw />} loading={q.isFetching} onClick={() => q.refetch()}>
          {t.refresh}
        </Button>
      </div>
      <Partial services={q.data.partial} />
      {children(q.data)}
    </div>
  );
}

/**
 * Kartu stat ringkas (bento): label kecil di atas, angka besar tabular di bawah. `to` = seluruh kartu jadi tautan
 * (label aria menyebut nama + angka). `alert` = titik status bila angka > 0 (butuh tindakan); angka 0 diredam.
 */
function KpiCard({ id, value, label, basis, info, to, hint, icon, size = 'md', alert, className, full }: {
  id: string; value: string; label: string; basis?: 'ACTUAL' | 'ESTIMATED'; info?: ReactNode; to?: string; hint?: string;
  icon?: ReactNode; size?: 'md' | 'lg'; alert?: 'on' | 'off'; className?: string; full?: string;
}) {
  const t = useDict('insights');
  const [open, setOpen] = useState(false);
  const calm = alert === 'off';
  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <p className="flex min-w-0 items-center gap-1.5 text-[12px] leading-snug font-bold text-b2b-muted">
          {alert && <span aria-hidden className={cx('size-2 shrink-0 rounded-full', alert === 'on' ? 'bg-amber-500 ring-4 ring-amber-500/20' : 'bg-b2b-line')} />}
          {icon && <span aria-hidden className="shrink-0 [&>svg]:size-4">{icon}</span>}
          <span className="line-clamp-2" title={label}>{label}</span>
        </p>
        {basis === 'ESTIMATED' && <Badge tone="amber">{t.basis[basis]}</Badge>}
        {info && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`kpi-${id}`}
            aria-label={t.infoLabel(label)}
            onClick={() => setOpen((v) => !v)}
            className="-m-3.5 shrink-0 p-3.5 text-b2b-muted hover:text-b2b-ink focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-b2b-ink"
          >
            <Info className="size-4" />
          </button>
        )}
      </div>
      <div className="mt-auto flex items-end justify-between gap-2 pt-3">
        <p
          title={full}
          className={cx(
            'min-w-0 truncate leading-none font-black tracking-tight tabular-nums',
            size === 'lg' ? 'text-[clamp(2rem,4.2vw,3rem)]' : 'text-[clamp(1.6rem,3vw,2.25rem)]',
            calm ? 'text-b2b-muted' : 'text-b2b-ink',
          )}
        >
          <span aria-hidden={full && full !== value ? true : undefined}>{value}</span>
          {full && full !== value && <span className="sr-only">{full}</span>}
        </p>
        {to && <ArrowRight className="mb-0.5 size-4 shrink-0 text-b2b-muted transition group-hover:translate-x-0.5 group-hover:text-b2b-ink motion-reduce:transition-none" aria-hidden />}
      </div>
      {info && open && (
        <div id={`kpi-${id}`} className="mt-3 border-t border-dashed border-b2b-line pt-3 text-xs text-b2b-muted">
          {info}
        </div>
      )}
    </>
  );
  const cls = cx('b2b-surface flex min-w-0 flex-col justify-between rounded-none border border-b2b-line p-3.5', size === 'lg' && 'b2b-accent-top pt-4.5', calm && 'bg-b2b-bg/40', className);
  return to ? (
    <Link
      to={to}
      aria-label={`${label}: ${value}. ${hint ?? ''}`.trim()}
      className={cx(cls, 'group transition hover:border-b2b-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink')}
    >
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

// ---------------- Ringkasan ----------------
const USER_KPIS = ['users_total', 'users_new', 'dau', 'wau', 'mau', 'listeners_mau'];
const MONEY_ORDER = ['subscription_revenue_net', 'ticket_gmv_net', 'ticket_gmv_gross', 'ticket_refunds', 'ticket_service_fee', 'premium_active', 'pro_active'];
const CONTENT_KPIS = ['streams', 'tickets_sold', 'events_upcoming', 'releases_new'];

function SummaryTab({ range }: { range: InsightRange }) {
  const t = useDict('insights');
  const days = { '7d': 7, '30d': 30, '90d': 90 }[range];
  const q = useQuery({ queryKey: ['insights', 'summary', range], queryFn: () => api<InsightsSummary>(`${BASE}/summary`, { query: { range } }), staleTime: STALE, placeholderData: keepPreviousData });
  const status = useQuery({ queryKey: ['status'], queryFn: () => api<{ ok: boolean }>('/v1/status'), staleTime: 30_000, refetchInterval: 30_000 });
  return (
    <Load q={q} skeleton={<><Skel n={6} /><Skel n={4} h="h-64" /></>}>
      {(s) => {
        const card = (k: string, extra?: { size?: 'md' | 'lg'; className?: string }) => {
          const def = definitionFor(s.definitions?.kpis, k);
          return (
            <KpiCard
              key={k}
              id={k}
              {...extra}
              label={t.kpi[k] ?? k}
              value={kpiText(k, s.kpis[k], extra?.size === 'lg' ? fmt.idr : fmt.idrShort, fmt.num, t.noValue)}
              full={kpiText(k, s.kpis[k], fmt.idr, fmt.num, t.noValue)}
              basis={def?.label}
              info={
                def && (
                  <>
                    <p>
                      <span className="font-bold text-b2b-ink">{t.definitionFormula}:</span> {def.formula}
                    </p>
                    {def.note && <p className="mt-1">{def.note}</p>}
                    {kpiKind(k) === 'money' && <p className="mt-1">{t.definitionBasis(days)}</p>}
                  </>
                )
              }
            />
          );
        };
        const series = {
          signups: toPoints(s.iam?.users.signups),
          dau: toPoints(s.iam?.active.series),
          streams: toPoints(s.playback?.streams.series),
          revenue: toPoints(s.finance?.revenue_series),
          tickets: toPoints(s.ticketing?.tickets_sold.series),
        };
        // Bento: kolom 2 (HP) → 4 (md); kartu pertama bagian uang lebar 2 → total sel selalu genap, tanpa lubang.
        const bento = 'grid grid-flow-dense grid-cols-2 gap-3 md:grid-cols-4 md:gap-4';
        const h2 = 'mb-3 font-label text-xs font-bold tracking-[0.12em] text-b2b-muted uppercase';
        const queue = (k: string, to: string, hint: string, icon: ReactNode) => {
          const n = s.kpis[k];
          return <KpiCard key={k} id={k} icon={icon} label={t.kpi[k]!} value={kpiText(k, n, fmt.idr, fmt.num, t.noValue)} to={to} hint={hint} alert={n == null ? undefined : n > 0 ? 'on' : 'off'} />;
        };
        return (
          <div className="space-y-8">
            <section aria-labelledby="ins-m">
              <h2 id="ins-m" className={h2}>{t.sections.money}</h2>
              <div className={bento}>
                {MONEY_ORDER.map((k, i) => (i === 0 ? card(k, { size: 'lg', className: 'col-span-2' }) : card(k)))}
              </div>
            </section>
            <section aria-labelledby="ins-q">
              <h2 id="ins-q" className={h2}>{t.sections.queues}</h2>
              <div className={bento}>
                {queue('kyc_pending', '/admin/kyc', t.queueLinks.kyc, <ShieldCheck />)}
                {queue('releases_in_review', '/admin/qc', t.queueLinks.qc, <ListChecks />)}
                {queue('disputes_open', '/admin/disputes', t.queueLinks.disputes, <Scale />)}
                <Link
                  to="/admin/platform"
                  aria-label={`${t.sections.health}: ${status.data ? (status.data.ok ? t.healthOk : t.healthBad) : t.noValue}. ${t.healthLink}`}
                  className="b2b-surface group flex min-w-0 flex-col justify-between rounded-none border border-b2b-line p-3.5 transition hover:border-b2b-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink"
                >
                  <p className="flex items-center gap-1.5 text-[12px] font-bold text-b2b-muted">
                    <span aria-hidden className={cx('size-2 shrink-0 rounded-full', status.data ? (status.data.ok ? 'bg-emerald-500' : 'bg-red-500') : 'bg-b2b-line')} />
                    <Activity className="size-4" aria-hidden /> {t.sections.health}
                  </p>
                  <div className="mt-3 flex items-end justify-between gap-2">
                    <p className="text-[clamp(1.6rem,3vw,2.25rem)] leading-none font-black tracking-tight text-b2b-ink">{status.data ? (status.data.ok ? t.healthOk : t.healthBad) : t.noValue}</p>
                    <ArrowRight className="mb-0.5 size-4 shrink-0 text-b2b-muted transition group-hover:translate-x-0.5 group-hover:text-b2b-ink motion-reduce:transition-none" aria-hidden />
                  </div>
                </Link>
              </div>
            </section>
            <section aria-labelledby="ins-u">
              <h2 id="ins-u" className={h2}>{t.sections.users}</h2>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4 2xl:grid-cols-6">{USER_KPIS.map((k) => card(k))}</div>
            </section>
            <section aria-labelledby="ins-c">
              <h2 id="ins-c" className={h2}>{t.sections.content}</h2>
              <div className={bento}>{CONTENT_KPIS.map((k) => card(k))}</div>
            </section>
            <section aria-labelledby="ins-t">
              <h2 id="ins-t" className={h2}>{t.sections.trends}</h2>
              <div className="grid gap-3 md:gap-4 lg:grid-cols-2 lg:[&>*:last-child:nth-child(odd)]:col-span-2">
                <TrendCard title={t.trendTitles.signups} data={series.signups} available={!!s.iam} />
                <TrendCard title={t.trendTitles.dau} data={series.dau} available={!!s.iam} note={s.iam ? t.trendNote(s.iam.active.series_days) : undefined} />
                <TrendCard title={t.trendTitles.streams} data={series.streams} available={!!s.playback} />
                <TrendCard title={t.trendTitles.revenue} data={series.revenue} available={!!s.finance} format={fmt.idr} />
                <TrendCard title={t.trendTitles.tickets} data={series.tickets} available={!!s.ticketing} />
              </div>
            </section>
          </div>
        );
      }}
    </Load>
  );
}

function TrendCard({ title, data, available, note, format }: { title: string; data: { x: string; y: number }[]; available: boolean; note?: string; format?: (n: number) => string }) {
  const t = useDict('insights');
  return (
    <Card title={title}>
      {available && data.length ? <LineChart data={data} label={title} height={200} format={format} /> : <p className="py-10 text-center text-sm text-b2b-muted">{available ? t.empty.title : t.noValue}</p>}
      {note && <p className="mt-2 text-xs text-b2b-muted">{note}</p>}
    </Card>
  );
}

// ---------------- Demografi ----------------
/** Batas error: gagal memuat chunk peta / render peta tidak boleh menjatuhkan halaman (tabel tetap tampil). */
class MapBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function DemographicsTab() {
  const t = useDict('insights');
  const q = useQuery({ queryKey: ['insights', 'demographics'], queryFn: () => api<InsightsDemographics>(`${BASE}/demographics`), staleTime: STALE });
  return (
    <Load q={q} skeleton={<><Skel n={2} h="h-96" /></>}>
      {(d) => (d.iam ? <DemoBody d={d} iam={d.iam} /> : <p className="py-10 text-center text-sm text-b2b-muted">{t.empty.title}</p>)}
    </Load>
  );
}

function DemoBody({ d, iam }: { d: InsightsDemographics; iam: NonNullable<InsightsDemographics['iam']> }) {
  const t = useDict('insights');
  const m = t.demo;
  const k = d.k ?? INSIGHTS_K_MIN;
  const [showUsers, setShowUsers] = useState(true);
  const [showEvents, setShowEvents] = useState(false);
  const [tilesFailed, setTilesFailed] = useState(false);
  const [mapFailed, setMapFailed] = useState(false);
  const userPts = useMemo(() => validHeat(iam.heat), [iam.heat]);
  const eventPts = useMemo(() => validHeat(d.ticketing?.heat_events), [d.ticketing]);
  const tip = useCallback((label: string, n: string, unit: string) => m.pointTip(label, n, unit), [m]);
  const layers: MapLayer[] = useMemo(
    () => [
      { id: 'users', points: userPts, gradient: HEAT_GRADIENTS.users, unit: m.legendUsers.toLowerCase(), visible: showUsers },
      { id: 'events', points: eventPts, gradient: HEAT_GRADIENTS.events, unit: m.legendEvents.toLowerCase(), visible: showEvents },
    ],
    [userPts, eventPts, showUsers, showEvents, m],
  );
  const mapHeight = 'h-[320px] sm:h-[440px]';
  const rows = cityRows(iam.cities, iam.cities_other, iam.unknown);
  const empty = !userPts.length && !(showEvents && eventPts.length);
  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card title={m.mapTitle}>
          <p className="mb-3 text-xs text-b2b-muted">{m.mapHint}</p>
          <fieldset className="mb-3 flex flex-wrap gap-x-5 gap-y-1">
            <legend className="sr-only">{m.layers}</legend>
            <Toggle checked={showUsers} onChange={setShowUsers} label={m.layerUsers} />
            <Toggle checked={showEvents} onChange={setShowEvents} label={m.layerEvents} disabled={!eventPts.length} />
          </fieldset>
          <div className={cx('relative isolate overflow-hidden border border-b2b-line', mapHeight)}>
            {mapFailed ? (
              <p role="status" className="grid h-full place-items-center bg-b2b-bg p-6 text-center text-sm text-b2b-muted">{m.mapFailed}</p>
            ) : (
              <MapBoundary fallback={<p role="status" className="grid h-full place-items-center bg-b2b-bg p-6 text-center text-sm text-b2b-muted">{m.mapFailed}</p>}>
                <Suspense fallback={<div className="grid h-full place-items-center bg-b2b-bg"><span className="text-sm text-b2b-muted">{m.mapLoading}</span></div>}>
                  <InsightsMap layers={layers} label={m.mapLabel} formatNumber={fmt.num} tip={tip} onTilesFailed={setTilesFailed} onFailed={() => setMapFailed(true)} />
                </Suspense>
              </MapBoundary>
            )}
            {empty && !mapFailed && <p role="status" className="pointer-events-none absolute inset-x-4 top-4 z-[500] bg-b2b-card/95 p-2 text-center text-sm text-b2b-muted">{m.mapEmpty}</p>}
          </div>
          {tilesFailed && !mapFailed && <p role="status" className="mt-2 text-xs text-amber-700">{m.tilesFailed}</p>}
          <div className="mt-3 flex flex-wrap gap-x-8 gap-y-3">
            {showUsers && <Legend title={m.legendUsers} stops={legendStops(userPts)} gradient={HEAT_GRADIENTS.users} low={m.legendLow} high={m.legendHigh} />}
            {showEvents && <Legend title={m.legendEvents} stops={legendStops(eventPts)} gradient={HEAT_GRADIENTS.events} low={m.legendLow} high={m.legendHigh} />}
          </div>
        </Card>
        <Card title={m.cities} action={<span className="text-xs text-b2b-muted tabular-nums">{m.totalUsers(fmt.num(iam.users_total))}</span>}>
          <div className="max-h-[28rem] overflow-y-auto">
            <Table head={[m.colCity, m.colUsers]}>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="px-4 py-2.5 font-bold text-b2b-ink">{r.kind === 'city' ? r.label : r.kind === 'other' ? m.other : m.unknown}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{maskedCount(r.count, fmt.num, k)}</td>
                </tr>
              ))}
            </Table>
          </div>
          <p className="mt-3 text-xs text-b2b-muted">{m.belowK(k)}</p>
        </Card>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={m.provinces}>
          <div className="max-h-96 overflow-y-auto">
            <Table head={[m.colProvince, m.colUsers]}>
              {iam.provinces.map((p) => (
                <tr key={p.code}>
                  <td className="px-4 py-2.5 font-bold text-b2b-ink">{p.name}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmt.num(p.count)}</td>
                </tr>
              ))}
              {(iam.provinces_other === null || iam.provinces_other > 0) && (
                <tr>
                  <td className="px-4 py-2.5 text-b2b-muted">{m.otherProvinces}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{maskedCount(iam.provinces_other, fmt.num, k)}</td>
                </tr>
              )}
            </Table>
          </div>
        </Card>
        <Card title={m.eventCities}>
          {d.ticketing?.event_cities.length ? (
            <div className="max-h-96 overflow-y-auto">
              <Table head={[m.colCity, m.colEvents, m.colTickets]}>
                {d.ticketing.event_cities.map((c) => (
                  <tr key={c.key}>
                    <td className="px-4 py-2.5 font-bold text-b2b-ink">{cityLabel(c.key)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{fmt.num(c.events)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{fmt.num(c.tickets)}</td>
                  </tr>
                ))}
              </Table>
            </div>
          ) : (
            <p className="py-8 text-center text-sm text-b2b-muted">{d.ticketing ? m.eventCitiesEmpty : t.noValue}</p>
          )}
        </Card>
      </div>
      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
        <GroupCard title={m.age} g={iam.age} labels={m.ageKeys} k={k} indicative />
        <GroupCard title={m.gender} g={iam.gender} labels={m.genderKeys} k={k} indicative />
        <GroupCard title={m.locale} g={iam.locale} labels={m.localeKeys} k={k} />
        <GroupCard title={m.signup} g={iam.signup_method} labels={m.signupKeys} k={k} />
        <GroupCard title={m.orgTypes} g={{ cells: iam.org_types, other: 0 }} labels={m.orgKeys} k={k} />
      </div>
    </div>
  );
}

function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className={cx('inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm font-bold text-b2b-ink', disabled && 'cursor-not-allowed opacity-50')}>
      <input type="checkbox" className="size-4 accent-[var(--chart-1)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function Legend({ title, stops, gradient, low, high }: { title: string; stops: { min: number; mid: number; max: number } | null; gradient: Record<number, string>; low: string; high: string }) {
  if (!stops) return null;
  return (
    <div className="min-w-44" role="group" aria-label={title}>
      <p className="mb-1 font-label text-[11px] font-bold tracking-[0.1em] text-b2b-muted uppercase">{title}</p>
      <div className="h-2.5 w-44 border border-b2b-line" style={{ background: gradientCss(gradient) }} aria-hidden />
      <p className="mt-1 flex w-44 justify-between text-[11px] text-b2b-muted tabular-nums">
        <span>{fmt.num(stops.min)} <span className="sr-only">{low}</span></span>
        <span>{fmt.num(stops.mid)}</span>
        <span>{fmt.num(stops.max)} <span className="sr-only">{high}</span></span>
      </p>
    </div>
  );
}

function GroupCard({ title, g, labels, k, indicative }: { title: string; g: DemoGroup & { fill_rate?: number | null }; labels: Record<string, string>; k: number; indicative?: boolean }) {
  const t = useDict('insights').demo;
  const { shown, hidden } = splitCells(g.cells);
  const name = (key: string) => labels[key] ?? key;
  const pct = fillPercent(g.fill_rate);
  return (
    <Card title={title} action={indicative ? <Badge tone="amber">{t.indicative}</Badge> : undefined}>
      {indicative && (
        <p className="mb-3 text-xs text-b2b-muted">
          <span className="font-bold text-b2b-ink">{pct === null ? t.fillHidden : t.fill(pct)}.</span> {t.indicativeNote}
        </p>
      )}
      {shown.length ? <BarList data={shown.map((c) => ({ label: name(c.key), value: c.count }))} /> : <p className="py-4 text-center text-sm text-b2b-muted">—</p>}
      {(hidden.length > 0 || (g.other ?? 1) > 0) && (
        <ul className="mt-3 space-y-0.5 border-t border-dashed border-b2b-line pt-3 text-xs text-b2b-muted">
          {hidden.length > 0 && <li>{t.hiddenCells(k, hidden.map(name).join(', '))}</li>}
          {g.other !== 0 && <li className="tabular-nums">{t.othersCell(maskedCount(g.other, fmt.num, k))}</li>}
        </ul>
      )}
    </Card>
  );
}

// ---------------- Analitik ----------------
function AnalyticsTab({ range }: { range: InsightRange }) {
  const t = useDict('insights');
  const a = t.an;
  const q = useQuery({ queryKey: ['insights', 'analytics', range], queryFn: () => api<InsightsAnalytics>(`${BASE}/analytics`, { query: { range } }), staleTime: STALE, placeholderData: keepPreviousData });
  return (
    <Load q={q} skeleton={<Skel n={4} h="h-64" />}>
      {(d) => {
        const c = d.content;
        const city = splitCells((d.ticketing?.tickets_by_city ?? []).map((x) => ({ key: x.key, count: x.tickets })));
        return (
          <div className="grid gap-6 lg:grid-cols-2">
            <Card title={a.topTracks}>
              {c?.top_tracks.length ? <BarList data={c.top_tracks.map((x) => ({ label: `${x.title} — ${x.artist}`, value: x.streams }))} unit={a.streamsUnit} /> : <p className="py-6 text-center text-sm text-b2b-muted">{c ? a.empty : t.noValue}</p>}
              <p className="mt-3 text-xs text-b2b-muted">{a.publicOnly}</p>
            </Card>
            <div className="grid content-start gap-6">
              <Card title={a.topArtists}>
                {c?.top_artists.length ? <BarList data={c.top_artists.map((x) => ({ label: x.name, value: x.streams }))} unit={a.streamsUnit} max={8} /> : <p className="py-6 text-center text-sm text-b2b-muted">{c ? a.empty : t.noValue}</p>}
              </Card>
              <Card title={a.topGenres}>
                {c?.top_genres.length ? <BarList data={c.top_genres.map((x) => ({ label: x.genre, value: x.streams }))} unit={a.streamsUnit} /> : <p className="py-6 text-center text-sm text-b2b-muted">{c ? a.empty : t.noValue}</p>}
                {!!c?.top_genres.length && <p className="mt-3 text-xs text-b2b-muted">{a.genreBasis}</p>}
              </Card>
            </div>
            <Card title={a.checkout}>
              <p className="mb-3 text-xs text-b2b-muted">{a.checkoutHint}</p>
              {d.checkout ? (
                <Table head={[a.colPurpose, a.colCreated, a.colPaid, a.colRate]}>
                  {Object.entries(d.checkout).map(([purpose, v]) => (
                    <tr key={purpose}>
                      <td className="px-4 py-2.5 font-bold text-b2b-ink">{a.purposes[purpose] ?? purpose}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{fmt.num(v.created)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{fmt.num(v.paid)}</td>
                      <td className="px-4 py-2.5 text-right font-bold tabular-nums">{rateText(v.rate)}</td>
                    </tr>
                  ))}
                </Table>
              ) : (
                <p className="py-6 text-center text-sm text-b2b-muted">{t.noValue}</p>
              )}
            </Card>
            <Card title={a.ticketsByCity}>
              {d.ticketing && (
                <p className="mb-3 text-sm text-b2b-muted">
                  <span className="font-bold text-b2b-ink">{a.orders}:</span> {a.ordersLine(fmt.num(d.ticketing.orders.created), fmt.num(d.ticketing.orders.paid), rateText(d.ticketing.orders.rate))}
                </p>
              )}
              {city.shown.length ? <BarList data={city.shown.map((x) => ({ label: cityLabel(x.key), value: x.count }))} unit={a.ticketsUnit} max={10} /> : <p className="py-6 text-center text-sm text-b2b-muted">{d.ticketing ? a.ticketsByCityEmpty : t.noValue}</p>}
              {city.hidden.length > 0 && <p className="mt-3 text-xs text-b2b-muted">{a.hiddenCities(INSIGHTS_K_MIN, city.hidden.map(cityLabel).join(', '))}</p>}
            </Card>
          </div>
        );
      }}
    </Load>
  );
}
