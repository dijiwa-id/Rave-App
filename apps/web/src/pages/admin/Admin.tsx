import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeft, ArrowRight, BadgeCheck, Search, Briefcase, Coins, Crown, Gem, GraduationCap, Mic2, Podcast, Ticket, Headphones, Images, ListMusic, Shapes, PlugZap, Radio, DatabaseBackup, Disc3, FileClock, Gauge, Gavel, HardDrive, IdCard, KeyRound, LayoutDashboard, Megaphone, Scale, ShieldCheck, PanelsTopLeft, SlidersHorizontal, Users, Workflow, Newspaper } from 'lucide-react';
import { ADMIN_PERMISSIONS, ADMIN_ROLE_LABEL, type AdminPermission, type AdminRole } from '@rave/domain/settings';
import { can, isSuperAdmin, useAuth } from '@/stores/auth';
import { B2BLayout, type B2BNavItem } from '@/layouts/B2BLayout';
import { api, fmt } from '@/lib/api';
import { WEB_VERSION } from '@/lib/version';
import { RAVE_SERVICES, SERVICE_TYPES, serviceHref } from '@/lib/raveServices';
import { useDict } from '@/lib/i18n';
import type { AdminBankAccountRow, AdminPayoutRow, AdminRefundRow, Dispute, Me, MemberType, PayoutStatus, Release, TicketRefundReason } from '@/lib/types';
import { Badge, Button, Card, cx, Field, Input, Modal, PageHeader, Select, Stat, Textarea, toast } from '@/components/ui';
import { Empty, QueryState, Table } from '@/components/b2b/common';
import { ChoiceCards, CopyText, DetailHeader, DetailNotice, DetailSection, Initial, KV, MiniStat, ModalActions, ReasonDialog, StatStrip } from '@/components/b2b/AdminDetail';
import { ReleaseStatusBadge } from '../studio/Releases';
import { label } from '@/lib/label';
import { VerifiedBadge } from '@/components/ui/VerifiedBadge';


// Tab Premium dimuat terpisah (hanya bila dibuka).
const AdminInsights = lazy(() => import('./AdminInsights'));
const PremiumUserPanel = lazy(() => import('./AdminPremium').then((m) => ({ default: m.PremiumUserPanel })));

type AdminNavItem = B2BNavItem & { perms?: AdminPermission[]; superOnly?: boolean };

/** Saring menu sesuai izin; judul seksi pindah ke item pertama yang tersisa (seksi kosong hilang). */
function visibleNav(items: AdminNavItem[], allowed: (n: AdminNavItem) => boolean): AdminNavItem[] {
  const out: AdminNavItem[] = [];
  let pending: string | undefined;
  for (const it of items) {
    if (it.section) pending = it.section;
    if (!allowed(it)) continue;
    out.push({ ...it, section: pending });
    pending = undefined;
  }
  return out;
}

export function AdminLayout() {
  const user = useAuth((s) => s.user);
  const n = useDict('admin').nav;
  const cmsTitle = useDict('cms').title;
  const svc = useDict('admin').services;
  const premiumNav = useDict('premium').admin;
  // Menu mengikuti izin peran ("Peran & Akses"); halaman & API menegakkan hal yang sama.
  // Seksi sidebar = area izin di "Peran & Akses" (ADMIN_PERMISSIONS[*].area): menu & seksi mengikuti izin peran,
  // seksi tanpa item yang boleh dibuka otomatis tersembunyi. Platform & pengaturan layanan khusus Super Admin.
  const area = (p: AdminPermission) => n.areas[ADMIN_PERMISSIONS[p].area as keyof typeof n.areas] ?? ADMIN_PERMISSIONS[p].area;
  const NAV: AdminNavItem[] = [
    { to: '/admin', label: n.dashboard, icon: LayoutDashboard, end: true, section: n.overviewSection },
    // Seksi Konten
    { to: '/admin/qc', label: n.qc, icon: Disc3, perms: ['qc.review'], section: area('qc.review') },
    { to: '/admin/categories', label: n.categories, icon: Shapes, perms: ['catalog.curate'] },
    { to: '/admin/artwork', label: n.artwork, icon: Images, perms: ['catalog.curate'] },
    { to: '/admin/editorial', label: n.editorial, icon: ListMusic, perms: ['library.curate'] },
    { to: '/admin/news', label: n.news, icon: Newspaper, perms: ['news.publish'] },
    { to: '/admin/podcasts', label: n.podcasts, icon: Headphones, perms: ['podcast.moderate'] },
    { to: '/admin/live', label: n.live, icon: Radio, perms: ['live.moderate'] },
    // Seksi Iklan
    { to: '/admin/ads', label: n.ads, icon: Megaphone, perms: ['ads.manage', 'ads.review'], section: area('ads.manage') },
    // Seksi Kepercayaan
    { to: '/admin/kyc', label: n.kyc, icon: IdCard, perms: ['kyc.review'], section: area('kyc.review') },
    { to: '/admin/disputes', label: n.disputes, icon: Gavel, perms: ['dispute.resolve'] },
    // Seksi Tiket
    { to: '/admin/ticketing/waiting-room', label: n.waitingRoom, icon: Ticket, perms: ['ticketing.manage'], section: area('ticketing.manage') },
    // Seksi Keuangan
    { to: '/admin/finance', label: n.finance, icon: Scale, perms: ['finance.view', 'finance.refund', 'finance.payout'], section: area('finance.view') },
    { to: '/admin/pro', label: n.pro, icon: Crown, perms: ['finance.view', 'billing.manage'] },
    { to: '/admin/premium', label: premiumNav.subs.title, icon: Gem, perms: ['finance.view', 'billing.manage'], end: true },
    { to: '/admin/royalty', label: n.royalty, icon: Coins, perms: ['royalty.manage', 'finance.view'] },
    // Seksi Pengguna
    { to: '/admin/users', label: n.users, icon: Users, perms: ['users.view'], section: area('users.view') },
    { to: '/admin/verifications', label: n.verifications, icon: BadgeCheck, perms: ['users.verify'] },
    { to: '/admin/premium/students', label: premiumNav.students.title, icon: GraduationCap, perms: ['membership.verify'] },
    { to: '/admin/audit', label: n.audit, icon: FileClock, perms: ['audit.view'] },
    // Platform — tata kelola (khusus Super Admin, tidak dapat didelegasikan).
    { to: '/admin/platform', label: n.platformDashboard, icon: Gauge, end: true, section: n.platformSection, superOnly: true },
    { to: '/admin/platform/settings', label: n.settings, icon: SlidersHorizontal, superOnly: true },
    { to: '/admin/platform/roles', label: n.roles, icon: KeyRound, superOnly: true },
    { to: '/admin/platform/admins', label: n.admins, icon: ShieldCheck, superOnly: true },
    { to: '/admin/platform/landing', label: cmsTitle, icon: PanelsTopLeft, superOnly: true },
    // Pengaturan layanan per jenis: siap → grup pengaturannya; belum siap → halaman "Dalam pengembangan" (badge Segera).
    ...SERVICE_TYPES.flatMap((type) =>
      RAVE_SERVICES.filter((s) => s.type === type && s.nav !== false).map((s, i) => ({
        to: serviceHref(s),
        label: svc.items[s.id as keyof typeof svc.items].name,
        icon: s.icon,
        section: i === 0 ? n.serviceTypes[type] : undefined,
        badge: s.status === 'soon' ? svc.soonBadge : undefined,
        superOnly: true,
      })),
    ),
    { to: '/admin/platform/storage', label: n.storage, icon: HardDrive, section: n.infraSection, superOnly: true },
    { to: '/admin/platform/backups', label: n.backups, icon: DatabaseBackup, superOnly: true },
    { to: '/admin/platform/integrations', label: n.integrations, icon: PlugZap, superOnly: true },
    { to: '/admin/platform/bus', label: n.bus, icon: Workflow, superOnly: true },
  ];
  const sup = isSuperAdmin(user);
  const role = user?.admin_role as AdminRole | null | undefined;
  return (
    <B2BLayout
      product={sup ? 'Super Admin' : 'Back Office'}
      accent="#1F5C52"
      nav={visibleNav(NAV, (n) => (n.superOnly ? sup : !n.perms || can(user, ...n.perms)))}
      roleLabel={(role && ADMIN_ROLE_LABEL[role]) ?? (sup ? 'Super Admin' : 'Admin')}
    />
  );
}

/** Beranda /admin: Super Admin = dasbor insight (#120); peran lain tetap kartu antrean di bawah. */
export function AdminDashboard() {
  const user = useAuth((s) => s.user);
  if (isSuperAdmin(user))
    return (
      <Suspense fallback={<div className="h-96 animate-pulse bg-b2b-ink/10" aria-hidden />}>
        <AdminInsights />
      </Suspense>
    );
  return <StaffDashboard />;
}

function StaffDashboard() {
  const user = useAuth((s) => s.user);
  const d = useDict('admin');
  const t = d.dashboard;
  const sup = isSuperAdmin(user);
  // Kartu hanya untuk area yang boleh dibuka peran ini (tanpa memanggil API yang pasti ditolak).
  const show = { qc: can(user, 'qc.review'), kyc: can(user, 'kyc.review'), disputes: can(user, 'dispute.resolve'), finance: can(user, 'finance.view') };
  const status = useQuery({ queryKey: ['status'], queryFn: () => api<{ ok: boolean; version?: string; version_drift?: string[]; services: { service: string; ok: boolean; ms: number; version?: string | null }[] }>('/v1/status'), refetchInterval: 10_000 });
  const qc = useQuery({ queryKey: ['qc', 'IN_REVIEW'], enabled: show.qc, queryFn: () => api<{ data: Release[] }>('/v1/admin/qc/releases', { query: { status: 'IN_REVIEW' } }) });
  const kyc = useQuery({ queryKey: ['admin-kyc', 'PENDING'], enabled: show.kyc, queryFn: () => api<{ data: any[] }>('/v1/admin/iam/kyc', { query: { status: 'PENDING' } }) });
  const disputes = useQuery({ queryKey: ['admin-disputes'], enabled: show.disputes, queryFn: () => api<{ data: Dispute[] }>('/v1/admin/disputes') });
  const recon = useQuery({ queryKey: ['recon'], enabled: show.finance, queryFn: () => api<{ balanced: boolean }>('/v1/admin/finance/reconciliation') });
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          sup && (
          <Link to="/admin/platform" className="inline-flex h-8 items-center gap-2 rounded-none border border-b2b-line bg-b2b-card px-4 text-sm font-bold text-b2b-ink transition hover:border-b2b-ink">
            <Gauge className="size-4" /> {d.nav.platformDashboard} <ArrowRight className="size-4" />
          </Link>
          )
        }
      />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {show.qc && (
          <Link to="/admin/qc">
            <Stat label={t.qcPending} value={qc.data?.data.length ?? '—'} />
          </Link>
        )}
        {show.kyc && (
          <Link to="/admin/kyc">
            <Stat label={t.kycPending} value={kyc.data?.data.length ?? '—'} />
          </Link>
        )}
        {show.disputes && (
          <Link to="/admin/disputes">
            <Stat label={t.disputesOpen} value={disputes.data?.data.filter((x) => x.status === 'OPEN').length ?? '—'} />
          </Link>
        )}
        {show.finance && (
          <Link to="/admin/finance">
            <Stat label={t.ledger} value={recon.data ? (recon.data.balanced ? t.balanced : t.mismatch) : '—'} />
          </Link>
        )}
      </div>
      <Card className="mt-6" title={<span className="flex items-center gap-2"><Activity className="size-4" /> {t.health}</span>} action={status.data && <Badge tone={status.data.ok ? 'green' : 'red'}>{status.data.ok ? t.allNormal : t.degraded}</Badge>}>
        <QueryState q={status}>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {status.data?.services.map((s) => (
              <div key={s.service} className="flex items-center justify-between rounded-none border border-b2b-line p-3">
                <span className="text-sm font-bold">{s.service}</span>
                <span className={`flex items-center gap-1.5 text-xs font-semibold ${s.ok ? 'text-emerald-700' : 'text-red-600'}`}>
                  <span className={`size-2 rounded-full ${s.ok ? 'bg-emerald-500' : 'bg-red-500'}`} />
                  {s.ok ? `${s.ms} ms` : t.down}
                </span>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-b2b-muted tabular-nums">
            {t.versionLine(WEB_VERSION, status.data?.version ?? '—')}
            {!!status.data?.version_drift?.length && <span className="ml-2 font-semibold text-red-600">{t.versionDrift(status.data.version_drift.join(', '))}</span>}
          </p>
        </QueryState>
      </Card>
    </div>
  );
}

type QcSignal = { title: string; isrc: string | null; duplicate_release_id: string; duplicate_title: string };

/** Pengajuan ganti sampul untuk rilis yang sudah tayang — bandingkan sampul lama & baru. */
function CoverQueue() {
  const d = useDict('admin');
  const t = d.qc;
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['qc-covers'],
    queryFn: () => api<{ data: { id: string; title: string; status: string; artist_name: string; current_cover: string | null; pending_cover: string; submitted_at: string }[] }>('/v1/admin/qc/covers'),
  });
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  async function decide(id: string, approve: boolean) {
    try {
      await api(`/v1/admin/qc/covers/${id}/decision`, { body: approve ? { approve } : { approve, reason: why } });
      toast.success(approve ? t.coverApproved : t.coverRejectedToast);
      setRejecting(null);
      setWhy('');
      qc.invalidateQueries({ queryKey: ['qc-covers'] });
    } catch (e) {
      toast.error(e);
    }
  }
  if (!q.data?.data.length) return null;
  return (
    <Card title={t.coverQueue(q.data.data.length)} className="mb-6">
      <ul className="divide-y divide-b2b-line">
        {q.data.data.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-4 py-3">
            <div className="flex items-center gap-2">
              <figure className="text-center">
                {c.current_cover ? <img src={c.current_cover} alt="" className="size-20 object-cover opacity-70" /> : <div className="size-20 bg-b2b-bg" />}
                <figcaption className="mt-1 text-xs font-bold text-b2b-muted uppercase">{t.coverCurrent}</figcaption>
              </figure>
              <span className="text-b2b-muted">→</span>
              <figure className="text-center">
                <img src={c.pending_cover} alt="" className="size-20 object-cover ring-2 ring-amber-400" />
                <figcaption className="mt-1 text-xs font-bold text-amber-700 uppercase">{t.coverNew}</figcaption>
              </figure>
            </div>
            <div className="min-w-0 flex-1">
              <p className="font-bold">{c.title}</p>
              <p className="text-xs text-b2b-muted">
                {c.artist_name} · {label(d.common.status, c.status)} · {fmt.dateTime(c.submitted_at)}
              </p>
            </div>
            {rejecting === c.id ? (
              <div className="flex w-full flex-wrap items-end gap-2 md:w-auto">
                <Input value={why} onChange={(e) => setWhy(e.target.value)} placeholder={t.coverRejectReason} aria-label={t.coverRejectReason} className="w-full sm:w-64" />
                <Button size="sm" variant="danger" disabled={why.trim().length < 5} onClick={() => decide(c.id, false)}>
                  {d.common.reject}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRejecting(null)}>
                  {d.common.cancel}
                </Button>
              </div>
            ) : (
              <span className="inline-flex gap-2">
                <Button size="sm" variant="outline-ink" onClick={() => setRejecting(c.id)}>
                  {d.common.reject}
                </Button>
                <Button size="sm" variant="ink" onClick={() => decide(c.id, true)}>
                  {d.common.approve}
                </Button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

type ChangeRow = {
  id: string;
  title: string;
  status: string;
  artist_name: string;
  cover_url: string | null;
  submitted_at: string;
  current: { title: string; genre: string | null; label: string | null; explicit: boolean; release_date: string; tracks: { id: string; title: string; explicit: boolean; track_number: number }[] };
  changes: { release: Record<string, unknown>; tracks: Record<string, Record<string, unknown>>; note: string | null };
};

/** Antrean pengajuan perubahan metadata rilis LIVE/SCHEDULED: tampilkan beda lama → baru, setujui / tolak beralasan. */
function ChangesQueue() {
  const d = useDict('admin');
  const t = d.qc;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['qc-changes'], queryFn: () => api<{ data: ChangeRow[] }>('/v1/admin/qc/changes') });
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  const show = (v: unknown) => (typeof v === 'boolean' ? (v ? t.yes : t.no) : v == null || v === '' ? '—' : String(v));
  async function decide(id: string, approve: boolean) {
    try {
      await api(`/v1/admin/qc/changes/${id}/decision`, { body: approve ? { approve } : { approve, reason: why } });
      toast.success(approve ? t.changesApproved : t.changesRejectedToast);
      setRejecting(null);
      setWhy('');
      qc.invalidateQueries({ queryKey: ['qc-changes'] });
      qc.invalidateQueries({ queryKey: ['qc'] });
    } catch (e) {
      toast.error(e);
    }
  }
  if (!q.data?.data.length) return null;
  return (
    <Card title={t.changesQueue(q.data.data.length)} className="mb-6">
      <ul className="divide-y divide-b2b-line">
        {q.data.data.map((c) => {
          const cur = c.current as unknown as Record<string, unknown>;
          return (
            <li key={c.id} className="flex flex-wrap gap-4 py-3">
              {c.cover_url ? <img src={c.cover_url} alt="" className="size-16 object-cover" /> : <div className="size-16 bg-b2b-bg" />}
              <div className="min-w-0 flex-1">
                <p className="font-bold">{c.title}</p>
                <p className="text-xs text-b2b-muted">
                  {c.artist_name} · {label(d.common.status, c.status)} · {fmt.dateTime(c.submitted_at)}
                </p>
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
                  {Object.entries(c.changes.release ?? {}).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="font-semibold text-b2b-muted">{t.changesFields[k] ?? k}</dt>
                      <dd>
                        <span className="line-through opacity-60">{show(cur[k])}</span> → <strong>{show(v)}</strong>
                      </dd>
                    </div>
                  ))}
                  {Object.entries(c.changes.tracks ?? {}).map(([tid, ch]) => {
                    const tr = c.current.tracks.find((x) => x.id === tid);
                    return Object.entries(ch).map(([k, v]) => (
                      <div key={tid + k} className="contents">
                        <dt className="font-semibold text-b2b-muted">
                          {t.changesTrack(tr?.track_number ?? 0)} · {t.changesFields[k] ?? k}
                        </dt>
                        <dd>
                          <span className="line-through opacity-60">{show(tr ? (tr as unknown as Record<string, unknown>)[k] : null)}</span> → <strong>{show(v)}</strong>
                        </dd>
                      </div>
                    ));
                  })}
                </dl>
                {c.changes.note && <p className="mt-2 text-xs text-b2b-muted italic">{t.changesNote(c.changes.note)}</p>}
              </div>
              {rejecting === c.id ? (
                <div className="flex w-full flex-wrap items-end gap-2 md:w-auto">
                  <Input value={why} onChange={(e) => setWhy(e.target.value)} placeholder={t.changesRejectReason} aria-label={t.changesRejectReason} className="w-full sm:w-64" />
                  <Button size="sm" variant="danger" disabled={why.trim().length < 5} onClick={() => decide(c.id, false)}>
                    {d.common.reject}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRejecting(null)}>
                    {d.common.cancel}
                  </Button>
                </div>
              ) : (
                <span className="inline-flex items-start gap-2">
                  <Button size="sm" variant="outline-ink" onClick={() => setRejecting(c.id)}>
                    {d.common.reject}
                  </Button>
                  <Button size="sm" variant="ink" onClick={() => decide(c.id, true)}>
                    {d.common.approve}
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

type NameRow = { artist_id: string; slug: string; image_url: string | null; current_name: string; pending_name: string; submitted_at: string };

/** Antrean pengajuan ganti nama artis terverifikasi: nama lama → baru, setujui / tolak beralasan (slug tetap). */
function NameQueue() {
  const d = useDict('admin');
  const t = d.qc;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['qc-artist-names'], queryFn: () => api<{ data: NameRow[] }>('/v1/admin/qc/artist-names') });
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  async function decide(id: string, approve: boolean) {
    if (busy) return;
    setBusy(id);
    try {
      await api(`/v1/admin/qc/artist-names/${id}/decision`, { body: approve ? { approve } : { approve, reason: why.trim() } });
      toast.success(approve ? t.namesApproved : t.namesRejectedToast);
      setRejecting(null);
      setWhy('');
      qc.invalidateQueries({ queryKey: ['qc-artist-names'] });
      if (approve) qc.invalidateQueries({ queryKey: ['artist'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  }
  if (!q.data?.data.length) return null;
  return (
    <Card title={t.namesQueue(q.data.data.length)} className="mb-6">
      <p className="mb-2 text-xs text-b2b-muted">{t.namesHint}</p>
      <ul className="divide-y divide-b2b-line">
        {q.data.data.map((r) => (
          <li key={r.artist_id} className="flex flex-wrap items-center gap-4 py-3">
            {r.image_url ? <img src={r.image_url} alt="" width={48} height={48} loading="lazy" className="size-12 rounded-full object-cover" /> : <span className="grid size-12 shrink-0 place-items-center rounded-full bg-b2b-bg"><Initial name={r.current_name} /></span>}
            <div className="min-w-0 flex-1">
              <p className="break-words">
                <span className="line-through opacity-60">{r.current_name}</span> → <strong>{r.pending_name}</strong>
              </p>
              <p className="text-xs text-b2b-muted">
                <Link to={`/app/artist/${r.slug}`} target="_blank" className="underline">
                  {t.namesSlug(r.slug)}
                </Link>{' '}
                · {fmt.dateTime(r.submitted_at)}
              </p>
            </div>
            {rejecting === r.artist_id ? (
              <div className="flex w-full flex-wrap items-end gap-2 md:w-auto">
                <Input value={why} onChange={(e) => setWhy(e.target.value)} placeholder={t.namesRejectReason} aria-label={t.namesRejectReason} className="w-full sm:w-64" />
                <Button size="sm" variant="danger" loading={busy === r.artist_id} disabled={why.trim().length < 5} onClick={() => decide(r.artist_id, false)}>
                  {d.common.reject}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRejecting(null)}>
                  {d.common.cancel}
                </Button>
              </div>
            ) : (
              <span className="inline-flex items-start gap-2">
                <Button size="sm" variant="outline-ink" disabled={!!busy} onClick={() => { setWhy(''); setRejecting(r.artist_id); }}>
                  {d.common.reject}
                </Button>
                <Button size="sm" variant="ink" loading={busy === r.artist_id} disabled={!!busy} onClick={() => decide(r.artist_id, true)}>
                  {d.common.approve}
                </Button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function AdminQc() {
  const d = useDict('admin');
  const t = d.qc;
  const [status, setStatus] = useState('IN_REVIEW');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['qc', status], queryFn: () => api<{ data: Release[] }>('/v1/admin/qc/releases', { query: { status } }) });
  const [reject, setReject] = useState<Release | null>(null);
  const [takedown, setTakedown] = useState<Release | null>(null);
  const [reason, setReason] = useState('');
  async function takeDown(id: string, why: string) {
    try {
      await api(`/v1/admin/qc/releases/${id}/takedown`, { body: { reason: why } });
      toast.success(t.toastTakenDown);
      setTakedown(null);
      setReason('');
      qc.invalidateQueries({ queryKey: ['qc'] });
    } catch (e) {
      toast.error(e);
    }
  }
  async function decide(id: string, approve: boolean, why?: string) {
    try {
      await api(`/v1/admin/qc/releases/${id}/decision`, { body: { approve, reason: why } });
      toast.success(approve ? t.toastApproved : t.toastRejected);
      setReject(null);
      setReason('');
      qc.invalidateQueries({ queryKey: ['qc'] });
    } catch (e) {
      toast.error(e);
    }
  }
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={d.common.filterStatus} className="w-full sm:w-44">
            {['IN_REVIEW', 'SCHEDULED', 'LIVE', 'REJECTED', 'TAKEN_DOWN'].map((s) => (
              <option key={s} value={s}>
                {label(d.common.status, s)}
              </option>
            ))}
          </Select>
        }
      />
      <CoverQueue />
      <ChangesQueue />
      <NameQueue />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <div className="space-y-4">
          {q.data?.data.map((r) => (
            <Card key={r.id}>
              <div className="flex flex-wrap gap-5">
                {r.cover_url ? <img src={r.cover_url} alt="" className="size-28 rounded-none object-cover" /> : <div className="size-28 rounded-none bg-b2b-bg" />}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-lg font-extrabold">{r.title}</p>
                    <ReleaseStatusBadge status={r.status} />
                    {r.explicit && <Badge>E</Badge>}
                  </div>
                  <p className="text-sm text-b2b-muted">
                    {r.artist.name} · {label(d.common.status, r.type)} · {r.genre} · {r.label ?? t.independent} · {t.releasedOn(fmt.date(r.release_date))}
                  </p>
                  <ol className="mt-2 space-y-1 text-sm">
                    {r.tracks.map((t) => (
                      <li key={t.id} className="flex gap-2">
                        <span className="w-5 text-b2b-muted">{t.track_number}</span>
                        <span className="font-semibold">{t.title}</span>
                        <span className="text-b2b-muted">{fmt.duration(t.duration_ms)}</span>
                        {t.isrc && <span className="font-mono text-xs text-b2b-muted">{t.isrc}</span>}
                      </li>
                    ))}
                  </ol>
                  {r.qc_reason && <p className="mt-2 text-sm text-red-600">{r.qc_reason}</p>}
                  {(r as Release & { qc_warnings?: string[] }).qc_warnings?.map((w) => (
                    <p key={w} className="mt-1 text-xs font-semibold text-amber-700">⚠ {w}</p>
                  ))}
                  {!!(r as Release & { qc_signals?: QcSignal[] }).qc_signals?.length && (
                    <div className="mt-2 rounded-none border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
                      <p className="font-bold">{t.dupSignals}</p>
                      {(r as Release & { qc_signals: QcSignal[] }).qc_signals.map((x, i) => (
                        <p key={i}>{t.similarTo(x.title, x.isrc ? ` (${x.isrc})` : '', x.duplicate_title)}</p>
                      ))}
                    </div>
                  )}
                </div>
                {r.status === 'IN_REVIEW' && (
                  <div className="flex flex-col gap-2">
                    <Button variant="ink" size="sm" onClick={() => decide(r.id, true)}>
                      {d.common.approve}
                    </Button>
                    <Button variant="outline-ink" size="sm" onClick={() => setReject(r)}>
                      {d.common.reject}
                    </Button>
                  </div>
                )}
                {(r.status === 'LIVE' || r.status === 'SCHEDULED') && (
                  <div>
                    <Button variant="outline-ink" size="sm" onClick={() => setTakedown(r)}>
                      {t.takedown}
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      </QueryState>
      <Modal open={!!reject} onClose={() => setReject(null)} title={t.rejectTitle(reject?.title)}>
        <Field label={t.reasonToArtist}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.rejectPlaceholder} />
        </Field>
        <Button variant="danger" className="mt-3" disabled={!reason.trim()} onClick={() => decide(reject!.id, false, reason)}>
          {t.rejectRelease}
        </Button>
      </Modal>
      <Modal open={!!takedown} onClose={() => setTakedown(null)} title={t.takedownTitle(takedown?.title)}>
        <p className="mb-3 text-sm text-b2b-muted">{t.takedownBody}</p>
        <Field label={t.takedownReason}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.takedownPlaceholder} />
        </Field>
        <Button variant="danger" className="mt-3" disabled={reason.trim().length < 3} onClick={() => takeDown(takedown!.id, reason.trim())}>
          {t.takedownRelease}
        </Button>
      </Modal>
    </div>
  );
}

export function AdminKyc() {
  const d = useDict('admin');
  const t = d.kyc;
  const [status, setStatus] = useState('PENDING');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-kyc', status], queryFn: () => api<{ data: any[] }>('/v1/admin/iam/kyc', { query: { status } }) });
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function decide(id: string, approve: boolean, reason?: string) {
    setBusy(true);
    try {
      await api(`/v1/admin/iam/kyc/${id}/decision`, { body: { approve, reason } });
      toast.success(approve ? t.approved : t.rejected);
      setRejecting(null);
      qc.invalidateQueries({ queryKey: ['admin-kyc'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={d.common.filterStatus} className="w-full sm:w-40">
            {['PENDING', 'VERIFIED', 'REJECTED'].map((s) => (
              <option key={s} value={s}>
                {label(d.common.status, s)}
              </option>
            ))}
          </Select>
        }
      />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((k) => (
            <tr key={k.id}>
              <td className="px-4 py-3 font-bold">{k.full_name}</td>
              <td className="px-4 py-3">{k.level}</td>
              <td className="px-4 py-3 font-mono text-xs">{k.id_number_masked}</td>
              <td className="px-4 py-3">{k.business_name ?? '—'}</td>
              <td className="px-4 py-3">{fmt.dateTime(k.created_at)}</td>
              <td className="px-4 py-3">
                <Badge tone={k.status === 'VERIFIED' ? 'green' : k.status === 'REJECTED' ? 'red' : 'amber'}>{label(d.common.status, k.status)}</Badge>
                {k.reason && <p className="mt-1 text-xs text-b2b-muted">{k.reason}</p>}
              </td>
              <td className="px-4 py-3 text-right whitespace-nowrap">
                {k.status === 'PENDING' && (
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ink" onClick={() => decide(k.id, true)}>
                      {d.common.approve}
                    </Button>
                    <Button size="sm" variant="outline-ink" onClick={() => setRejecting(k.id)}>
                      {d.common.reject}
                    </Button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      <ReasonDialog open={!!rejecting} title={t.rejectTitle} body={t.rejectBody} confirmLabel={t.reject} danger busy={busy} onClose={() => setRejecting(null)} onSubmit={(r) => rejecting && decide(rejecting, false, r)} />
    </div>
  );
}

export function AdminDisputes() {
  const dd = useDict('admin');
  const t = dd.disputes;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-disputes'], queryFn: () => api<{ data: Dispute[] }>('/v1/admin/disputes') });
  const [sel, setSel] = useState<Dispute | null>(null);
  const [outcome, setOutcome] = useState<'RELEASE_TO_ARTIST' | 'REFUND_PROMOTOR' | 'FORCE_MAJEURE'>('RELEASE_TO_ARTIST');
  const [award, setAward] = useState(0);
  const [note, setNote] = useState('');
  async function resolve() {
    try {
      await api(`/v1/admin/disputes/${sel!.id}/resolve`, { body: outcome === 'FORCE_MAJEURE' ? { outcome, note, awarded_costs: award } : { outcome, note } });
      toast.success(t.resolved);
      setSel(null);
      setNote('');
      qc.invalidateQueries({ queryKey: ['admin-disputes'] });
    } catch (e) {
      toast.error(e);
    }
  }
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((d) => (
            <tr key={d.id}>
              <td className="px-4 py-3 whitespace-nowrap">
                {fmt.dateTime(d.created_at)}
                {d.status === 'OPEN' && d.age_days != null && <p className="mt-1 text-xs text-b2b-muted">{t.age(d.age_days)}</p>}
              </td>
              <td className="px-4 py-3 font-mono text-xs">{d.booking_id.slice(0, 8)}…</td>
              <td className="px-4 py-3">{d.by_party}</td>
              <td className="max-w-sm px-4 py-3">
                {d.kind === 'FORCE_MAJEURE' && <Badge tone="amber">{t.fmBadge}</Badge>} {d.reason}
              </td>
              <td className="px-4 py-3">
                <Badge tone={d.status === 'OPEN' ? 'red' : 'neutral'}>{label(dd.common.status, d.status)}</Badge>
                {d.status === 'OPEN' && d.escalated_at && (
                  <span title={t.escalatedHint(fmt.dateTime(d.escalated_at))}>
                    {' '}
                    <Badge tone="amber">{t.escalated}</Badge>
                  </span>
                )}
                {d.outcome && <p className="mt-1 text-xs text-b2b-muted">{label(dd.common.status, d.outcome)}</p>}
              </td>
              <td className="px-4 py-3 text-right">
                {d.status === 'OPEN' && (
                  <Button size="sm" variant="ink" onClick={() => setSel(d)}>
                    {dd.common.decide}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      <Modal open={!!sel} onClose={() => setSel(null)} title={t.modalTitle}>
        <p className="mb-3 text-sm text-b2b-muted">{sel?.reason}</p>
        {sel?.kind === 'FORCE_MAJEURE' && (
          <div className="mb-3 space-y-1 border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            <p className="font-bold">{t.fmEvidence}</p>
            <p className="break-words whitespace-pre-wrap">{sel.evidence}</p>
            {sel.claimed_costs != null && <p className="text-b2b-muted">{t.fmClaimed(fmt.idr(sel.claimed_costs))}</p>}
          </div>
        )}
        <Field label={t.decision}>
          <Select value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="RELEASE_TO_ARTIST">{t.releaseToArtist}</option>
            <option value="REFUND_PROMOTOR">{t.refundPromotor}</option>
            {sel?.kind === 'FORCE_MAJEURE' && <option value="FORCE_MAJEURE">{t.fmOutcome}</option>}
          </Select>
        </Field>
        {outcome === 'FORCE_MAJEURE' && (
          <div className="mt-3">
            <Field label={t.fmAward} hint={t.fmAwardHint}>
              <Input type="number" min={0} value={award || ''} onChange={(e) => setAward(Math.max(0, Number(e.target.value) || 0))} />
            </Field>
          </div>
        )}
        <div className="mt-3">
          <Field label={t.note}>
            <Textarea required value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
        <Button variant="ink" className="mt-3" disabled={!note.trim()} onClick={resolve}>
          {t.save}
        </Button>
      </Modal>
    </div>
  );
}

const REFUND_STATUS_TONE: Record<AdminRefundRow['refund']['status'], 'amber' | 'red' | 'blue' | 'green'> = {
  REVIEW: 'amber',
  FAILED: 'red',
  PENDING: 'blue',
  COMPLETED: 'green',
};

/** Antrean refund tiket: pembayaran terlambat yang menunggu keputusan (REVIEW) & refund gagal di atas. */
function RefundQueue() {
  const d = useDict('admin');
  const t = d.refunds;
  const REFUND_REASON: Record<TicketRefundReason, string> = t.reason;
  const qc = useQueryClient();
  // Melihat antrean: finance.view; memutuskan / mengirim ulang / menyelesaikan: finance.refund.
  const canRefund = can(useAuth((s) => s.user), 'finance.refund');
  const [filter, setFilter] = useState<'' | AdminRefundRow['refund']['status']>('');
  const [deciding, setDeciding] = useState<AdminRefundRow | null>(null);
  const [form, setForm] = useState({ pct: 100, refund_fee: true, note: '' });
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState<AdminRefundRow | null>(null);
  const [mform, setMform] = useState({ transfer_ref: '', note: '' });
  async function retry(r: AdminRefundRow) {
    try {
      await api(`/v1/admin/finance/refunds/${r.order_id}/retry`, { body: {} });
      toast.success(t.toastRetried);
      qc.invalidateQueries({ queryKey: ['admin-refunds'] });
    } catch (e) {
      toast.error(e);
    }
  }
  async function completeManual() {
    if (!manual) return;
    setBusy(true);
    try {
      await api(`/v1/admin/finance/refunds/${manual.order_id}/complete-manual`, { body: mform });
      toast.success(t.toastManualDone);
      qc.invalidateQueries({ queryKey: ['admin-refunds'] });
      setManual(null);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const q = useQuery({
    queryKey: ['admin-refunds', filter],
    queryFn: () => api<{ data: AdminRefundRow[]; counts: Record<string, number> }>('/v1/admin/ticketing/refunds', { query: { status: filter || undefined } }),
  });
  async function decide() {
    if (!deciding) return;
    setBusy(true);
    try {
      await api(`/v1/admin/ticketing/orders/${deciding.order_id}/refund`, { body: form });
      toast.success(t.toastSubmitted);
      qc.invalidateQueries({ queryKey: ['admin-refunds'] });
      setDeciding(null);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const counts = q.data?.counts ?? {};
  const urgent = (counts.REVIEW ?? 0) + (counts.FAILED ?? 0);
  return (
    <Card title={t.title} className="mt-6">
      <div className="mb-4 flex flex-wrap gap-2">
        {([['', t.all], ['REVIEW', t.status.REVIEW], ['FAILED', t.status.FAILED], ['PENDING', t.status.PENDING], ['COMPLETED', t.status.COMPLETED]] as const).map(([v, label]) => (
          <button
            key={v}
            onClick={() => setFilter(v)}
            className={`rounded-none border px-3 py-1.5 text-xs font-bold ${filter === v ? 'border-b2b-ink bg-b2b-ink text-b2b-on-ink' : 'border-b2b-line text-b2b-muted'}`}
          >
            {label}
            {v && counts[v] ? ` · ${counts[v]}` : ''}
          </button>
        ))}
        {urgent > 0 && <span className="self-center text-xs font-bold text-red-600">{t.needAction(urgent)}</span>}
      </div>
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((r) => (
            <tr key={r.order_id}>
              <td className="px-4 py-3">
                <p className="font-bold">{r.holder_name}</p>
                <p className="text-xs text-b2b-muted">{r.event.title}</p>
                {r.note && <p className="mt-1 text-xs text-b2b-muted italic">{r.note}</p>}
              </td>
              <td className="px-4 py-3 text-sm">{REFUND_REASON[r.refund.reason] ?? r.refund.reason}</td>
              <td className="px-4 py-3 tabular-nums">
                {r.refund.amount !== null ? fmt.idr(r.refund.amount) : '—'}
                <span className="block text-xs text-b2b-muted">{t.ofTotal(fmt.idr(r.total))}</span>
              </td>
              <td className="px-4 py-3">
                <Badge tone={REFUND_STATUS_TONE[r.refund.status]}>{t.status[r.refund.status]}</Badge>
              </td>
              <td className="px-4 py-3 text-xs whitespace-nowrap">{r.refund.requested_at ? fmt.dateTime(r.refund.requested_at) : '—'}</td>
              <td className="px-4 py-3 text-right">
                {canRefund && r.refund.status === 'FAILED' && (
                  <span className="inline-flex gap-2">
                    <Button size="sm" variant="outline-ink" onClick={() => retry(r)}>
                      {t.resend}
                    </Button>
                    <Button
                      size="sm"
                      variant="ink"
                      onClick={() => {
                        setMform({ transfer_ref: '', note: '' });
                        setManual(r);
                      }}
                    >
                      {t.completeManual}
                    </Button>
                  </span>
                )}
                {canRefund && r.refund.status === 'REVIEW' && (
                  <Button
                    size="sm"
                    variant="ink"
                    onClick={() => {
                      setForm({ pct: 100, refund_fee: true, note: '' });
                      setDeciding(r);
                    }}
                  >
                    {d.common.decide}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      {manual && (
        <Modal open onClose={() => setManual(null)} title={t.manualTitle}>
          <div className="space-y-4 text-sm">
            <p>
              {t.manualBodyA(manual.refund.amount !== null ? fmt.idr(manual.refund.amount) : t.funds)}{' '}
              <strong>{manual.holder_name}</strong> {t.manualBodyB}
            </p>
            {manual.note && <p className="rounded-none border border-red-500/30 bg-red-500/5 p-3 text-xs">{t.failCause(manual.note)}</p>}
            <Field label={t.transferRef}>
              <Input value={mform.transfer_ref} onChange={(e) => setMform({ ...mform, transfer_ref: e.target.value })} placeholder={t.transferPlaceholder} />
            </Field>
            <Field label={t.note} hint={d.common.auditHint}>
              <Textarea value={mform.note} onChange={(e) => setMform({ ...mform, note: e.target.value })} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline-ink" onClick={() => setManual(null)}>
                {d.common.cancel}
              </Button>
              <Button variant="ink" loading={busy} disabled={mform.transfer_ref.trim().length < 4 || mform.note.trim().length < 5} onClick={completeManual}>
                {t.markDone}
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {deciding && (
        <Modal open onClose={() => setDeciding(null)} title={t.decideTitle}>
          <div className="space-y-4 text-sm">
            <p>
              <strong>{deciding.holder_name}</strong>
              {t.decidePaid(fmt.idr(deciding.total))}
              <strong>{deciding.event.title}</strong>
              {t.decideNotIssued(REFUND_REASON[deciding.refund.reason])}
            </p>
            <Field label={t.pct}>
              <Input type="number" min={0} max={100} value={form.pct} onChange={(e) => setForm({ ...form, pct: Math.max(0, Math.min(100, Number(e.target.value))) })} />
            </Field>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.refund_fee} onChange={(e) => setForm({ ...form, refund_fee: e.target.checked })} /> {t.refundFee}
            </label>
            <Field label={t.decisionNote} hint={d.common.auditHint}>
              <Textarea value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline-ink" onClick={() => setDeciding(null)}>
                {d.common.cancel}
              </Button>
              <Button variant="ink" loading={busy} disabled={form.note.trim().length < 5} onClick={decide}>
                {t.refundBtn(fmt.idr(Math.floor((deciding.total * form.pct) / 100)))}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}

const PAYOUT_STATUS_TONE: Record<PayoutStatus, 'amber' | 'blue' | 'green' | 'red'> = {
  PENDING_APPROVAL: 'amber',
  REQUESTED: 'blue',
  PROCESSING: 'blue',
  COMPLETED: 'green',
  FAILED: 'red',
  REJECTED: 'red',
};

/** Antrean persetujuan payout (dual control §11.5): setujui / tolak oleh admin selain pemohon. */
function PayoutQueue() {
  const d = useDict('admin');
  const t = d.payouts;
  const qc = useQueryClient();
  const me = useAuth((s) => s.user);
  const canDecide = can(me, 'finance.payout');
  const [filter, setFilter] = useState<'' | PayoutStatus>('PENDING_APPROVAL');
  const [acting, setActing] = useState<{ row: AdminPayoutRow; kind: 'approve' | 'reject' | 'complete' } | null>(null);
  const [account, setAccount] = useState<{ id: string; bank: string; holder: string; number: string } | null>(null);
  async function reveal(r: AdminPayoutRow) {
    try {
      const a = await api<{ bank: string; holder: string; number: string }>(`/v1/admin/finance/payouts/${r.id}/reveal`, { body: {} });
      setAccount({ id: r.id, ...a });
    } catch (e) {
      toast.error(e);
    }
  }
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const q = useQuery({
    queryKey: ['admin-payouts', filter],
    queryFn: () => api<{ data: AdminPayoutRow[]; counts: Record<string, number>; threshold_idr: number; cooldown_hours: number; auto_complete: boolean }>('/v1/admin/finance/payouts', { query: { status: filter || undefined } }),
  });
  const mine = (r: AdminPayoutRow) => !!me && (r.requested_by === me.id || r.party_id === me.id || me.orgs.some((o) => o.id === r.party_id));
  async function submit() {
    if (!acting) return;
    setBusy(true);
    try {
      if (acting.kind === 'approve') await api(`/v1/admin/finance/payouts/${acting.row.id}/approve`, { body: { note: text.trim() || undefined } });
      else if (acting.kind === 'complete') await api(`/v1/admin/finance/payouts/${acting.row.id}/complete`, { body: { transfer_ref: text.trim() } });
      else await api(`/v1/admin/finance/payouts/${acting.row.id}/reject`, { body: { reason: text.trim() } });
      toast.success(acting.kind === 'approve' ? t.toastApproved : acting.kind === 'complete' ? t.toastCompleted : t.toastRejected);
      setAccount(null);
      qc.invalidateQueries({ queryKey: ['admin-payouts'] });
      qc.invalidateQueries({ queryKey: ['recon'] });
      setActing(null);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const counts = q.data?.counts ?? {};
  const pending = counts.PENDING_APPROVAL ?? 0;
  return (
    <Card title={t.title} className="mt-6">
      {q.data && <p className="-mt-1 mb-4 text-sm text-b2b-muted">{t.rules(fmt.idr(q.data.threshold_idr), q.data.cooldown_hours)}</p>}
      <div className="mb-4 flex flex-wrap gap-2">
        {([['PENDING_APPROVAL', t.status.PENDING_APPROVAL], ['REQUESTED', t.status.REQUESTED], ['COMPLETED', t.status.COMPLETED], ['REJECTED', t.status.REJECTED], ['', t.all]] as const).map(([v, label]) => (
          <button
            key={v}
            onClick={() => setFilter(v)}
            className={`rounded-none border px-3 py-1.5 text-xs font-bold ${filter === v ? 'border-b2b-ink bg-b2b-ink text-b2b-on-ink' : 'border-b2b-line text-b2b-muted'}`}
          >
            {label}
            {v && counts[v] ? ` · ${counts[v]}` : ''}
          </button>
        ))}
        {pending > 0 && <span className="self-center text-xs font-bold text-amber-700">{t.needAction(pending)}</span>}
      </div>
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((r) => {
            const held = r.status === 'REQUESTED' && r.hold_until && new Date(r.hold_until).getTime() > Date.now();
            const decidable = r.status === 'PENDING_APPROVAL' || r.status === 'REQUESTED';
            return (
              <tr key={r.id}>
                <td className="px-4 py-3">
                  <p className="font-bold">{r.bank.holder}</p>
                  <p className="text-xs text-b2b-muted">
                    {r.bank.bank} {r.bank.number} · <span className="font-mono">{r.party_id.slice(0, 8)}</span>
                  </p>
                  {r.bank_changed_at && <p className="mt-1 text-xs font-semibold text-amber-700">{t.bankChanged(fmt.dateTime(r.bank_changed_at))}</p>}
                  {r.decision_note && <p className="mt-1 text-xs text-b2b-muted italic">{r.decision_note}</p>}
                </td>
                <td className="px-4 py-3 font-bold tabular-nums">{fmt.idr(r.amount)}</td>
                <td className="px-4 py-3">
                  <Badge tone={PAYOUT_STATUS_TONE[r.status]}>{t.status[r.status]}</Badge>
                  {held && <span className="mt-1 block text-xs text-b2b-muted">{t.heldUntil(fmt.dateTime(r.hold_until!))}</span>}
                  {(r.bank_review === 'needs_review' || r.bank_review === 'rejected') && <span className="mt-1 block text-xs font-semibold text-amber-700">{d.bankReview.heldReview}</span>}
                </td>
                <td className="px-4 py-3 text-xs whitespace-nowrap">{fmt.dateTime(r.created_at)}</td>
                <td className="px-4 py-3 text-right">
                  {canDecide && decidable && (mine(r) ? (
                    <span className="text-xs text-b2b-muted">{t.selfNote}</span>
                  ) : (
                    <span className="inline-flex gap-2">
                      <Button size="sm" variant="outline-ink" onClick={() => { setText(''); setActing({ row: r, kind: 'reject' }); }}>
                        {d.common.reject}
                      </Button>
                      {r.status === 'PENDING_APPROVAL' && r.bank_review !== 'needs_review' && r.bank_review !== 'rejected' && (
                        <Button size="sm" variant="ink" onClick={() => { setText(''); setActing({ row: r, kind: 'approve' }); }}>
                          {d.common.approve}
                        </Button>
                      )}
                      {r.status === 'REQUESTED' && !held && r.bank_review !== 'needs_review' && r.bank_review !== 'rejected' && q.data && !q.data.auto_complete && (
                        <Button size="sm" variant="ink" onClick={() => { setText(''); setAccount(null); setActing({ row: r, kind: 'complete' }); }}>
                          {t.markTransferred}
                        </Button>
                      )}
                    </span>
                  ))}
                </td>
              </tr>
            );
          })}
        </Table>
      </QueryState>
      {acting && (
        <Modal open onClose={() => setActing(null)} title={acting.kind === 'approve' ? t.approveTitle : acting.kind === 'complete' ? t.completeTitle : t.rejectTitle}>
          <div className="space-y-4 text-sm">
            <p>
              <strong>{acting.row.bank.holder}</strong> — {t.confirmBody(fmt.idr(acting.row.amount), `${acting.row.bank.bank} ${acting.row.bank.number}`)}
            </p>
            {acting.kind === 'reject' && <p className="text-b2b-muted">{t.rejectBody}</p>}
            {acting.kind === 'complete' && (
              <div className="space-y-2 border border-b2b-line bg-b2b-bg p-3">
                <p className="text-b2b-muted">{t.completeBody}</p>
                {account?.id === acting.row.id ? (
                  <p className="font-mono text-base font-bold">
                    {account.bank} · {account.number} · {account.holder}
                  </p>
                ) : (
                  <Button size="sm" variant="outline-ink" onClick={() => reveal(acting.row)}>
                    {t.revealAccount}
                  </Button>
                )}
              </div>
            )}
            <Field label={acting.kind === 'approve' ? t.note : acting.kind === 'complete' ? t.transferRef : t.reason} hint={d.common.auditHint}>
              <Textarea value={text} onChange={(e) => setText(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline-ink" onClick={() => setActing(null)}>
                {d.common.cancel}
              </Button>
              <Button variant={acting.kind === 'reject' ? 'danger' : 'ink'} loading={busy} disabled={(acting.kind === 'reject' && text.trim().length < 5) || (acting.kind === 'complete' && text.trim().length < 4)} onClick={submit}>
                {acting.kind === 'approve' ? d.common.approve : acting.kind === 'complete' ? t.markTransferred : d.common.reject}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}

/** Antrean tinjauan rekening (#10): nama pemilik rekening vs nama KYC. Admin tidak boleh memutus rekening miliknya sendiri. */
function BankReviewQueue() {
  const d = useDict('admin');
  const t = d.bankReview;
  const qc = useQueryClient();
  const me = useAuth((s) => s.user);
  const canDecide = can(me, 'finance.payout');
  const [acting, setActing] = useState<{ row: AdminBankAccountRow; kind: 'approve' | 'reject' } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const q = useQuery({ queryKey: ['admin-bank-review'], queryFn: () => api<{ data: AdminBankAccountRow[] }>('/v1/admin/finance/bank-accounts', { query: { status: 'needs_review' } }) });
  const mine = (r: AdminBankAccountRow) => !!me && (r.party_id === me.id || me.orgs.some((o) => o.id === r.party_id));
  async function submit() {
    if (!acting) return;
    setBusy(true);
    try {
      await api(`/v1/admin/finance/bank-accounts/${acting.row.party_id}/decision`, { body: { decision: acting.kind, version: acting.row.version, note: text.trim() || undefined } });
      toast.success(acting.kind === 'approve' ? t.toastApproved : t.toastRejected);
      qc.invalidateQueries({ queryKey: ['admin-bank-review'] });
      qc.invalidateQueries({ queryKey: ['admin-payouts'] });
      setActing(null);
    } catch (e) {
      toast.error(e);
      qc.invalidateQueries({ queryKey: ['admin-bank-review'] }); // rekening mungkin berubah (409) — muat ulang
      setActing(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card title={t.title} className="mt-6">
      <p className="-mt-1 mb-4 text-sm text-b2b-muted">{t.subtitle}</p>
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((r) => (
            <tr key={r.party_id}>
              <td className="px-4 py-3">
                <p className="font-bold">{r.holder}</p>
                <p className="text-xs text-b2b-muted">
                  {r.bank} {r.number} · <span className="font-mono">{r.party_id.slice(0, 8)}</span>
                </p>
              </td>
              <td className="px-4 py-3">{r.kyc_name ?? <span className="text-xs text-b2b-muted">{r.review_reason === 'organization' ? t.noKyc : t.noKycRead}</span>}</td>
              <td className="px-4 py-3 text-xs">{r.review_reason ? t.reason[r.review_reason] ?? r.review_reason : ''}</td>
              <td className="px-4 py-3 tabular-nums">{r.open_payouts}</td>
              <td className="px-4 py-3 text-right">
                {canDecide && (mine(r) ? (
                  <span className="text-xs text-b2b-muted">{t.selfNote}</span>
                ) : (
                  <span className="inline-flex gap-2">
                    <Button size="sm" variant="outline-ink" onClick={() => { setText(''); setActing({ row: r, kind: 'reject' }); }}>
                      {d.common.reject}
                    </Button>
                    <Button size="sm" variant="ink" onClick={() => { setText(''); setActing({ row: r, kind: 'approve' }); }}>
                      {d.common.approve}
                    </Button>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      {acting && (
        <Modal open onClose={() => setActing(null)} title={acting.kind === 'approve' ? t.approveTitle : t.rejectTitle}>
          <div className="space-y-4 text-sm">
            <p>{t.body(acting.row.holder, acting.row.kyc_name ?? (acting.row.review_reason === 'organization' ? t.noKyc : t.noKycRead))}</p>
            <Field label={acting.kind === 'approve' ? t.note : t.reason2} hint={d.common.auditHint}>
              <Textarea value={text} onChange={(e) => setText(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline-ink" onClick={() => setActing(null)}>
                {d.common.cancel}
              </Button>
              <Button variant={acting.kind === 'reject' ? 'danger' : 'ink'} loading={busy} disabled={acting.kind === 'reject' && text.trim().length < 5} onClick={submit}>
                {acting.kind === 'approve' ? d.common.approve : d.common.reject}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}

export function AdminFinance() {
  const t = useDict('admin').finance;
  const svcName = useDict('admin').services.items.finance.name;
  const sup = isSuperAdmin(useAuth((s) => s.user));
  const recon = useQuery({
    queryKey: ['recon'],
    queryFn: () => api<{ balanced: boolean; total_debit: number; total_credit: number; accounts: { account: string; balance: number }[]; last_run_at: string }>('/v1/admin/finance/reconciliation'),
  });
  const [account, setAccount] = useState('');
  const ledger = useQuery({ queryKey: ['ledger', account], queryFn: () => api<{ data: any[] }>('/v1/admin/finance/ledger', { query: { account: account || undefined } }) });
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          // Tarif keuangan (PPN langganan, kompensasi pembatalan artis) diatur di pengaturan layanan — khusus Super Admin.
          sup && (
            <Link to={serviceHref('finance')} className="inline-flex h-8 items-center gap-2 rounded-none border border-b2b-line bg-b2b-card px-4 text-sm font-bold text-b2b-ink transition hover:border-b2b-ink">
              <SlidersHorizontal className="size-4" /> {svcName} <ArrowRight className="size-4" />
            </Link>
          )
        }
      />
      <QueryState q={recon}>
        {recon.data && (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Stat label={t.status} value={<span className={recon.data.balanced ? 'text-emerald-700' : 'text-red-600'}>{recon.data.balanced ? t.balanced : t.mismatch}</span>} hint={t.lastRun(fmt.dateTime(recon.data.last_run_at))} />
            <Stat label={t.totalDebit} value={fmt.idrShort(recon.data.total_debit)} />
            <Stat label={t.totalCredit} value={fmt.idrShort(recon.data.total_credit)} />
            <Stat label={t.accounts} value={recon.data.accounts.length} />
          </div>
        )}
      </QueryState>
      <PayoutQueue />
      <BankReviewQueue />
      <RefundQueue />
      <div className="mt-6 grid gap-6 lg:grid-cols-[380px_1fr]">
        <Card title={t.balances}>
          <ul className="max-h-[520px] divide-y divide-b2b-line overflow-y-auto text-sm">
            {recon.data?.accounts.map((a) => (
              <li key={a.account}>
                <button onClick={() => setAccount(a.account === account ? '' : a.account)} className={`flex w-full justify-between gap-3 py-2 text-left hover:opacity-70 ${a.account === account ? 'font-extrabold' : ''}`}>
                  <span className="truncate font-mono text-xs">{a.account}</span>
                  <span className="shrink-0 tabular-nums">{fmt.idr(a.balance)}</span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
        <Card title={account ? t.ledgerFor(account) : t.recentLedger}>
          <QueryState q={ledger} empty={ledger.data && !ledger.data.data.length ? <Empty title={t.noTx} /> : undefined}>
            <div className="space-y-3">
              {ledger.data?.data.map((tx: any) => (
                <div key={tx.id ?? tx.transaction_id} className="rounded-none border border-b2b-line p-3">
                  <div className="flex justify-between text-xs text-b2b-muted">
                    <span className="font-bold text-b2b-ink">{tx.kind ?? tx.type ?? tx.description}</span>
                    <span>{fmt.dateTime(tx.created_at)}</span>
                  </div>
                  {tx.reference_id && <p className="font-mono text-xs text-b2b-muted">{t.ref(tx.reference_id)}</p>}
                  <table className="mt-2 w-full text-xs">
                    <tbody>
                      {(tx.entries ?? tx.lines ?? []).map((e: any, i: number) => (
                        <tr key={i}>
                          <td className="py-0.5 font-mono">{e.account}</td>
                          <td className="w-28 text-right tabular-nums">{e.side === 'DEBIT' ? fmt.idr(e.amount) : ''}</td>
                          <td className="w-28 text-right tabular-nums">{e.side === 'CREDIT' ? fmt.idr(e.amount) : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </QueryState>
        </Card>
      </div>
    </div>
  );
}

const MEMBER_TYPES: MemberType[] = ['FREE', 'INDIVIDUAL', 'STUDENT', 'DUO'];
const memberTone = (m: MemberType): 'neutral' | 'blue' | 'amber' | 'purple' => (m === 'FREE' ? 'neutral' : m === 'DUO' ? 'blue' : m === 'STUDENT' ? 'amber' : 'purple');

/** Badge jenis member (+ masa berlaku). Paket berbayar yang sudah lewat tanggalnya = efektif Free. */
function MemberBadge({ u }: { u: Me }) {
  const t = useDict('admin').users;
  const m = u.member_type ?? (u.premium ? 'INDIVIDUAL' : 'FREE');
  const expired = m !== 'FREE' && !!u.member_until && new Date(u.member_until).getTime() <= Date.now();
  return (
    <div className="flex flex-col items-start gap-0.5">
      <Badge tone={expired ? 'neutral' : memberTone(m)}>{t.member[m]}</Badge>
      {m !== 'FREE' && u.member_until && <span className={cx('text-xs', expired ? 'text-red-600' : 'text-b2b-muted')}>{expired ? t.expired : t.until(fmt.date(u.member_until))}</span>}
    </div>
  );
}

/** Super Admin: ubah jenis member (Free/Individu/Pelajar/Duo) + masa berlaku opsional; alasan wajib (audit). */
function MemberModal({ user, onClose }: { user: Me | null; onClose: () => void }) {
  const t = useDict('admin').users;
  const qc = useQueryClient();
  const [type, setType] = useState<MemberType>('FREE');
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const current: MemberType = user ? (user.member_type ?? (user.premium ? 'INDIVIDUAL' : 'FREE')) : 'FREE';
  // Isi ulang form setiap kali modal dibuka untuk pengguna lain.
  if (user && opened !== user.id) {
    setOpened(user.id);
    setType(current);
    setUntil(user.member_until ? user.member_until.slice(0, 10) : '');
    setReason('');
  }
  const close = () => {
    setOpened(null);
    onClose();
  };
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const currentUntil = user?.member_until ? user.member_until.slice(0, 10) : '';
  const changed = type !== current || (type !== 'FREE' && until !== currentUntil);
  async function save() {
    if (!user) return;
    setSaving(true);
    try {
      // Tanggal = akhir hari itu (WIB) agar "berlaku sampai 31 Des" mencakup seluruh tanggal tersebut.
      const member_until = type === 'FREE' || !until ? null : `${until}T23:59:59+07:00`;
      await api(`/v1/admin/iam/users/${user.id}`, { method: 'PATCH', body: { member_type: type, member_until, reason: reason.trim() } });
      toast.success(t.saved(user.display_name, t.member[type]));
      qc.invalidateQueries({ queryKey: ['admin-users'] });
      qc.invalidateQueries({ queryKey: ['admin-user', user.id] });
      close();
    } catch (e) {
      toast.error(e);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal open={!!user} onClose={close} title={t.memberTitle} wide>
      {user && (
        <div className="space-y-4">
          <DetailHeader
            avatar={user.avatar_url ? <img src={user.avatar_url} alt="" className="size-full object-cover" /> : <Initial name={user.display_name} />}
            title={user.display_name}
            badges={user.verified ? <VerifiedBadge size={18} /> : undefined}
            meta={user.email ? <CopyText value={user.email} label={t.copyLabels.email} /> : undefined}
          />
          <StatStrip cols={3}>
            <MiniStat label={t.memberCurrent} value={<MemberBadge u={user} />} />
            <MiniStat label={t.memberNew} value={<Badge tone={memberTone(type)}>{t.member[type]}</Badge>} />
            <MiniStat label={t.memberUntil} value={type === 'FREE' ? '—' : until ? fmt.date(`${until}T12:00:00+07:00`) : t.memberNoLimit} />
          </StatStrip>
          <DetailSection title={t.memberType}>
            <ChoiceCards
              label={t.memberType}
              value={type}
              onChange={setType}
              cols={4}
              options={MEMBER_TYPES.map((m) => ({ value: m, title: t.member[m], hint: t.memberHints[m] }))}
            />
          </DetailSection>
          <div className={cx('grid gap-4', type !== 'FREE' && 'md:grid-cols-2')}>
            {type !== 'FREE' && (
              <Field label={t.memberUntil} hint={t.memberUntilHint}>
                <Input type="date" min={tomorrow} value={until} onChange={(e) => setUntil(e.target.value)} />
              </Field>
            )}
            <Field label={t.reason} hint={t.reasonHint}>
              <Textarea maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.reasonPlaceholder} />
            </Field>
          </div>
          <p className="text-xs text-b2b-muted">{t.memberNote}</p>
          <ModalActions onCancel={close} cancelLabel={t.cancel}>
            <Button variant="ink" loading={saving} disabled={!changed || reason.trim().length < 5} onClick={save}>
              {t.save}
            </Button>
          </ModalActions>
        </div>
      )}
    </Modal>
  );
}

type UserDetailData = {
  user: Me & { suspended_at?: string | null; onboarded?: boolean };
  identities: { provider: string; subject: string; created_at: string }[];
  orgs: { id: string; type: string; name: string; slug: string; city: string | null; verified: boolean; role: string; joined_at: string; members: number }[];
  sessions: { active: number; last_seen_at: string | null };
  kyc: { level: string; status: string; full_name: string; id_number_masked: string; reason: string | null; created_at: string } | null;
  verifications: { id: string; status: string; reason: string | null; created_at: string; decided_at: string | null }[];
  consents: { purpose: string; granted: boolean; updated_at: string }[];
  activity: { id: string; actor_id: string | null; actor_name: string | null; action: string; entity: string; entity_id: string | null; data: unknown; created_at: string }[];
};

const ORG_ROLE_TONE: Record<string, 'purple' | 'blue' | 'neutral'> = { OWNER: 'purple', ADMIN: 'blue' };
const KYC_TONE: Record<string, 'green' | 'blue' | 'red' | 'neutral'> = { APPROVED: 'green', VERIFIED: 'green', PENDING: 'blue', REJECTED: 'red' };

/** Ringkas `data` audit menjadi satu baris yang terbaca (alasan / perubahan); sisanya tersedia di Audit Log. */
function auditSummary(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof o.reason === 'string' && o.reason) parts.push(`“${o.reason}”`);
  for (const [k, v] of Object.entries(o)) {
    if (k === 'reason' || v == null || typeof v === 'object') continue;
    if (parts.length >= 3) break;
    parts.push(`${k}: ${String(v)}`);
  }
  return parts.length ? parts.join(' · ') : null;
}

type PendingAction = 'suspend' | 'unsuspend' | 'revoke' | null;

const USER_TABS = ['overview', 'premium', 'security', 'privacy', 'activity', 'danger'] as const;
type UserTab = (typeof USER_TABS)[number];

/** Tab halaman detail (gaya sama dengan tab Iklan). */
function UserTabs({ value, options, onChange }: { value: UserTab; options: { value: UserTab; label: ReactNode }[]; onChange: (v: UserTab) => void }) {
  return (
    <div className="flex flex-wrap gap-1 border-b-2 border-b2b-line pb-2" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'inline-flex items-center gap-1.5 rounded-none px-4 py-1.5 text-sm font-bold transition',
            value === o.value ? 'bg-b2b-ink text-b2b-on-ink' : 'text-b2b-muted hover:bg-b2b-ink/5 hover:text-b2b-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Angka kecil di samping label tab. */
const TabCount = ({ n }: { n: number }) => <span className="min-w-5 bg-b2b-ink/10 px-1 font-label text-xs tabular-nums">{n}</span>;

/**
 * Halaman detail pengguna `/admin/users/:id` (izin users.view). Tab (di URL `?tab=`): Ringkasan · Keamanan & verifikasi ·
 * Privasi · Aktivitas · Zona bahaya (Super Admin). Aksi: ubah member · tangguhkan/pulihkan · hapus akun (Super Admin),
 * cabut verifikasi (users.verify). Semua aksi beralasan (dialog, bukan prompt) & tercatat di audit log.
 */
export function AdminUserDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const loc = useLocation();
  const backTo = `/admin/users${(loc.state as { from?: string } | null)?.from ?? ''}`;
  const [params, setParams] = useSearchParams();
  const d = useDict('admin');
  const t = d.users;
  const f = t.fields;
  const fanDict = useDict('fan');
  const me = useAuth((x) => x.user);
  const sup = isSuperAdmin(me);
  const canVerify = can(me, 'users.verify');
  const canAudit = can(me, 'audit.view');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-user', id], enabled: !!id, queryFn: () => api<UserDetailData>(`/v1/admin/iam/users/${id}`) });
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction>(null);
  const [editing, setEditing] = useState<Me | null>(null);
  const premiumTab = can(me, 'finance.view', 'billing.manage', 'membership.verify');
  const tabs = USER_TABS.filter((x) => (x !== 'danger' || sup) && (x !== 'premium' || premiumTab));
  const tab: UserTab = tabs.includes(params.get('tab') as UserTab) ? (params.get('tab') as UserTab) : 'overview';
  const setTab = (v: UserTab) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (v === 'overview') n.delete('tab');
        else n.set('tab', v);
        return n;
      },
      { replace: true, state: loc.state },
    );

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['admin-user', id] });
    void qc.invalidateQueries({ queryKey: ['admin-users'] });
    void qc.invalidateQueries({ queryKey: ['admin-verifications'] });
  };
  const data = q.data;
  const u = data?.user;

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setPending(null);
      refresh();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  function submitPending(r: string) {
    if (!u) return;
    if (pending === 'revoke') void act(() => api(`/v1/admin/iam/users/${u.id}/verification/revoke`, { body: { reason: r } }), d.verifications.revoked);
    else if (pending) void act(() => api(`/v1/admin/iam/users/${u.id}`, { method: 'PATCH', body: { suspended: pending === 'suspend', reason: r } }), pending === 'suspend' ? t.suspendedOk : t.unsuspendedOk);
  }
  async function remove() {
    if (!u) return;
    setBusy(true);
    try {
      await api(`/v1/admin/iam/users/${u.id}`, { method: 'DELETE', body: { reason: reason.trim() } });
      toast.success(t.deleted(u.display_name));
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
      nav(backTo, { replace: true });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }

  const ownerOf = data?.orgs.filter((o) => o.role === 'OWNER').map((o) => o.name) ?? [];
  const blocked = !u ? null : u.id === me?.id ? t.deleteBlockedSelf : u.admin_role ? t.deleteBlockedAdmin : ownerOf.length ? t.deleteBlockedOwner(ownerOf.join(', ')) : null;
  const confirmKey = u?.email ?? u?.id ?? '';
  const consentLabel = (p: string) => (fanDict.settings.consents as Record<string, readonly [string, string]>)[p];
  const dialog: Record<Exclude<PendingAction, null>, { title: string; body: string; cta: string; danger?: boolean }> = {
    suspend: { title: t.suspendTitle, body: t.suspendBody, cta: t.suspend, danger: true },
    unsuspend: { title: t.unsuspendTitle, body: t.unsuspendBody, cta: t.unsuspend },
    revoke: { title: t.revokeTitle, body: t.revokeBody, cta: t.revokeVerify, danger: true },
  };
  const empty = <p className="text-sm text-b2b-muted">{t.empty}</p>;

  return (
    <div>
      <Link to={backTo} className="mb-4 inline-flex items-center gap-1.5 font-label text-xs font-bold tracking-[0.08em] text-b2b-muted uppercase hover:text-b2b-ink">
        <ArrowLeft className="size-3.5" /> {t.backToList}
      </Link>
      <QueryState q={q}>
        {u && data && (
          <div className="space-y-5">
            <DetailHeader
              avatar={u.avatar_url ? <img src={u.avatar_url} alt="" className="size-full object-cover" /> : <Initial name={u.display_name} />}
              title={<span className="text-[clamp(1.5rem,3vw,2rem)] leading-tight">{u.display_name}</span>}
              badges={
                <>
                  {u.verified && <VerifiedBadge size={22} />}
                  <Badge tone={u.suspended_at ? 'red' : 'green'}>{u.suspended_at ? t.suspended : t.active}</Badge>
                  {u.admin_role && <Badge tone="purple">{ADMIN_ROLE_LABEL[u.admin_role as AdminRole] ?? u.admin_role}</Badge>}
                </>
              }
              meta={
                <>
                  {u.email && <CopyText value={u.email} label={t.copyLabels.email} />}
                  {u.phone && <CopyText value={u.phone} label={t.copyLabels.phone} />}
                  <CopyText value={u.id} label={t.copyLabels.id} mono className="text-xs" />
                </>
              }
              actions={
                <>
                  {sup && (
                    <Button size="sm" variant="outline-ink" onClick={() => setEditing(u)}>
                      {t.editMember}
                    </Button>
                  )}
                  {canVerify && u.verified && (
                    <Button size="sm" variant="outline-ink" disabled={busy} onClick={() => setPending('revoke')}>
                      {t.revokeVerify}
                    </Button>
                  )}
                  {sup && u.id !== me?.id && (
                    <Button size="sm" variant={u.suspended_at ? 'ink' : 'outline-ink'} disabled={busy} onClick={() => setPending(u.suspended_at ? 'unsuspend' : 'suspend')}>
                      {u.suspended_at ? t.unsuspend : t.suspend}
                    </Button>
                  )}
                </>
              }
            />

            {u.suspended_at && <DetailNotice>{t.suspendedSince(fmt.dateTime(u.suspended_at))}</DetailNotice>}

            <StatStrip>
              <MiniStat label={f.member} value={<MemberBadge u={u} />} />
              <MiniStat label={f.verification} value={<VerificationBadge status={u.verification_status ?? 'NONE'} />} />
              <MiniStat label={f.joined} value={fmt.date(u.created_at)} hint={fmt.dateTime(u.created_at)} />
              <MiniStat label={f.lastSeen} value={data.sessions.last_seen_at ? fmt.date(data.sessions.last_seen_at) : '—'} hint={data.sessions.last_seen_at ? fmt.dateTime(data.sessions.last_seen_at) : undefined} />
              <MiniStat label={f.sessions} value={data.sessions.active} />
              <MiniStat label={t.sections.orgs} value={data.orgs.length} />
            </StatStrip>

            <UserTabs
              value={tab}
              onChange={setTab}
              options={tabs.map((v) => ({
                value: v,
                label: (
                  <>
                    {t.tabs[v]}
                    {v === 'activity' && <TabCount n={data.activity.length} />}
                    {v === 'security' && <TabCount n={data.identities.length} />}
                  </>
                ),
              }))}
            />

            <div role="tabpanel">
              {tab === 'overview' && (
                <div className="grid gap-4 lg:grid-cols-2">
                  <DetailSection title={t.sections.profile}>
                    <dl>
                      <KV k={f.fullName}>{u.full_name}</KV>
                      <KV k={f.birthDate}>{u.birth_date ? fmt.date(u.birth_date) : null}</KV>
                      <KV k={f.gender}>{u.gender ? (t.genders[u.gender] ?? u.gender) : null}</KV>
                      <KV k={f.city}>{u.city}</KV>
                      <KV k={f.bio}>{u.bio ? <span className="line-clamp-6 whitespace-pre-line">{u.bio}</span> : null}</KV>
                      <KV k={f.socials}>
                        {u.socials?.length
                          ? u.socials.map((s) => (
                              <a key={s} href={s} target="_blank" rel="noreferrer noopener" className="block truncate font-semibold text-rave-accent hover:underline">
                                {s.replace(/^https?:\/\/(www\.)?/, '')}
                              </a>
                            ))
                          : null}
                      </KV>
                    </dl>
                  </DetailSection>
                  <DetailSection title={t.sections.account}>
                    <dl>
                      <KV k={f.roles}>
                        <span className="flex flex-wrap gap-1">
                          {u.roles.map((r) => (
                            <Badge key={r}>{t.roleChips[r.toLowerCase()] ?? r}</Badge>
                          ))}
                        </span>
                      </KV>
                      <KV k={f.adminRole}>{u.admin_role ? (ADMIN_ROLE_LABEL[u.admin_role as AdminRole] ?? u.admin_role) : null}</KV>
                      <KV k={f.onboarded}>{u.onboarded ? t.yes : t.no}</KV>
                      <KV k={f.joined}>{fmt.dateTime(u.created_at)}</KV>
                      <KV k={f.lastSeen}>{data.sessions.last_seen_at ? fmt.dateTime(data.sessions.last_seen_at) : null}</KV>
                    </dl>
                  </DetailSection>
                  <DetailSection title={t.sections.orgs} className="lg:col-span-2">
                    {data.orgs.length ? (
                      <ul className="grid gap-2 sm:grid-cols-2">
                        {data.orgs.map((o) => (
                          <li key={o.id} className="flex items-center justify-between gap-3 border-2 border-b2b-line px-3 py-2.5 text-sm">
                            <span className="min-w-0">
                              <span className="font-semibold">{o.name}</span> {o.verified && <VerifiedBadge size={12} />}
                              <span className="block text-xs text-b2b-muted">
                                {t.orgTypes[o.type] ?? o.type} · {o.city ?? '—'} · {t.members(o.members)} · {t.joinedOn(fmt.date(o.joined_at))}
                              </span>
                            </span>
                            <Badge tone={ORG_ROLE_TONE[o.role] ?? 'neutral'}>{t.orgRoles[o.role] ?? o.role}</Badge>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      empty
                    )}
                  </DetailSection>
                </div>
              )}

              {tab === 'premium' && premiumTab && (
                <Suspense fallback={<div className="h-40 animate-pulse border-2 border-b2b-line bg-b2b-card" aria-busy />}>
                  <PremiumUserPanel userId={u.id} />
                </Suspense>
              )}

              {tab === 'security' && (
                <div className="grid gap-4 lg:grid-cols-2">
                  <DetailSection title={t.sections.logins}>
                    {data.identities.length ? (
                      <ul className="space-y-2 text-sm">
                        {data.identities.map((i) => (
                          <li key={i.provider + i.subject} className="flex items-center justify-between gap-3">
                            <span className="min-w-0">
                              <span className="font-semibold">{t.providers[i.provider] ?? i.provider}</span>
                              <span className="block text-xs text-b2b-muted">{t.linkedOn(fmt.date(i.created_at))}</span>
                            </span>
                            <span className="truncate font-mono text-xs text-b2b-muted">{['email', 'whatsapp'].includes(i.provider) ? i.subject : `${i.subject.slice(0, 6)}…`}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      empty
                    )}
                    <dl className="mt-3 border-t-2 border-dashed border-b2b-line pt-2">
                      <KV k={f.sessions}>{data.sessions.active}</KV>
                      <KV k={f.lastSeen}>{data.sessions.last_seen_at ? fmt.dateTime(data.sessions.last_seen_at) : null}</KV>
                    </dl>
                  </DetailSection>
                  <DetailSection title={f.kyc}>
                    <dl>
                      <KV k={f.verification}>
                        <VerificationBadge status={u.verification_status ?? 'NONE'} />
                      </KV>
                      <KV k={f.nik}>{u.id_number_masked ? <span className="font-mono text-xs">{u.id_number_masked}</span> : null}</KV>
                      {data.kyc && (
                        <>
                          <KV k={f.status}>
                            <span className="flex flex-wrap items-center gap-1.5">
                              <Badge tone={KYC_TONE[data.kyc.status] ?? 'neutral'}>{t.kycStatus[data.kyc.status] ?? data.kyc.status}</Badge>
                              <span className="text-xs text-b2b-muted">{data.kyc.level}</span>
                            </span>
                          </KV>
                          <KV k={f.fullName}>{data.kyc.full_name}</KV>
                          <KV k={t.submittedAt}>{fmt.dateTime(data.kyc.created_at)}</KV>
                          {data.kyc.reason && <KV k={t.reason}>“{data.kyc.reason}”</KV>}
                        </>
                      )}
                    </dl>
                  </DetailSection>
                  <DetailSection title={t.sections.verifications} className="lg:col-span-2">
                    {data.verifications.length ? (
                      <ol className="relative space-y-3 border-l-2 border-b2b-line pl-4 text-sm">
                        {data.verifications.map((v) => (
                          <li key={v.id} className="relative">
                            <span aria-hidden className="absolute top-1.5 -left-[21px] size-2.5 rotate-45 border-2 border-b2b-ink bg-b2b-card" />
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs text-b2b-muted">
                                {fmt.dateTime(v.created_at)}
                                {v.decided_at && ` · ${t.decidedOn(fmt.dateTime(v.decided_at))}`}
                              </span>
                              <Badge tone={v.status === 'APPROVED' ? 'green' : v.status === 'PENDING' ? 'blue' : v.status === 'CANCELLED' ? 'neutral' : 'red'}>{d.verifications.status[v.status] ?? v.status}</Badge>
                            </div>
                            {v.reason && <p className="mt-0.5">“{v.reason}”</p>}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      empty
                    )}
                  </DetailSection>
                </div>
              )}

              {tab === 'privacy' && (
                <DetailSection title={t.sections.consents}>
                  {data.consents.length ? (
                    <ul className="divide-y divide-b2b-line text-sm">
                      {data.consents.map((c) => {
                        const l = consentLabel(c.purpose);
                        return (
                          <li key={c.purpose} className="flex items-center justify-between gap-4 py-2.5">
                            <span className="min-w-0">
                              <span className="font-semibold">{l?.[0] ?? c.purpose}</span>
                              {l?.[1] && <span className="block text-xs text-b2b-muted">{l[1]}</span>}
                              <span className="block text-xs text-b2b-muted">{t.updatedOn(fmt.dateTime(c.updated_at))}</span>
                            </span>
                            <Badge tone={c.granted ? 'green' : 'neutral'}>{c.granted ? t.consentGranted : t.consentDenied}</Badge>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    empty
                  )}
                  <p className="mt-3 text-xs text-b2b-muted">{t.privacyNote}</p>
                </DetailSection>
              )}

              {tab === 'activity' && (
                <DetailSection
                  title={t.sections.activity}
                  action={
                    canAudit ? (
                      <Link to="/admin/audit" className="font-label text-xs font-bold tracking-[0.08em] text-rave-accent uppercase hover:underline">
                        {t.seeAudit}
                      </Link>
                    ) : undefined
                  }
                >
                  {data.activity.length ? (
                    <ul className="divide-y divide-b2b-line text-sm">
                      {data.activity.map((a) => {
                        const summary = auditSummary(a.data);
                        return (
                          <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5">
                            <span className="min-w-0">
                              <span className="font-semibold">{t.actions[a.action] ?? a.action}</span>
                              {t.actions[a.action] && <span className="ml-2 font-mono text-xs text-b2b-muted">{a.action}</span>}
                              {summary && (
                                <span className="block truncate text-xs text-b2b-muted" title={summary}>
                                  {summary}
                                </span>
                              )}
                            </span>
                            <span className="text-xs whitespace-nowrap text-b2b-muted">
                              {a.actor_id === u.id ? t.actorSelf : (a.actor_name ?? (a.actor_id ? `${a.actor_id.slice(0, 8)}…` : t.actorSystem))} · {fmt.dateTime(a.created_at)}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    empty
                  )}
                </DetailSection>
              )}

              {tab === 'danger' && sup && (
                <DetailSection title={t.sections.danger} tone="danger">
                  <p className="max-w-3xl text-sm">{t.deleteBody}</p>
                  {blocked ? (
                    <p className="mt-3 border-l-4 border-red-500 bg-red-500/10 px-3 py-2 text-sm font-semibold text-red-700">{blocked}</p>
                  ) : (
                    <div className="mt-4 grid max-w-3xl gap-3 md:grid-cols-2">
                      <Field label={t.reason} hint={t.reasonHint}>
                        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.reasonPlaceholderAction} />
                      </Field>
                      <Field label={t.deleteConfirmLabel(confirmKey)}>
                        <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" spellCheck={false} />
                      </Field>
                      <div className="flex justify-end md:col-span-2">
                        <Button variant="danger" loading={busy} disabled={reason.trim().length < 5 || confirm.trim().toLowerCase() !== confirmKey.toLowerCase()} onClick={remove}>
                          {t.deleteCta}
                        </Button>
                      </div>
                    </div>
                  )}
                </DetailSection>
              )}
            </div>
          </div>
        )}
      </QueryState>
      {pending && (
        <ReasonDialog
          open
          title={dialog[pending].title}
          body={dialog[pending].body}
          confirmLabel={dialog[pending].cta}
          danger={dialog[pending].danger}
          busy={busy}
          onClose={() => setPending(null)}
          onSubmit={submitPending}
        />
      )}
      <MemberModal user={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

const ROLE_FILTERS = ['all', 'fan', 'artist', 'manager', 'label', 'promotor', 'creator', 'admin'] as const;
type RoleFilter = (typeof ROLE_FILTERS)[number];
const ROLE_ICON: Record<RoleFilter, typeof Users> = { all: Users, fan: Headphones, artist: Mic2, manager: Briefcase, label: Disc3, promotor: Ticket, creator: Podcast, admin: ShieldCheck };

export function AdminUsers() {
  const t = useDict('admin').users;
  const sup = isSuperAdmin(useAuth((s) => s.user));
  const loc = useLocation();
  const nav = useNavigate();
  const [editing, setEditing] = useState<Me | null>(null);
  // Filter peran & kata kunci disimpan di URL (?role=&q=) → bisa dibagikan & bertahan saat kembali dari halaman detail.
  const [params, setParams] = useSearchParams();
  const role = ROLE_FILTERS.includes(params.get('role') as RoleFilter) ? (params.get('role') as RoleFilter) : 'all';
  const applied = params.get('q') ?? '';
  const [qstr, setQ] = useState(applied);
  const setParam = (k: 'role' | 'q', v: string) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (!v || (k === 'role' && v === 'all')) n.delete(k);
        else n.set(k, v);
        return n;
      },
      { replace: true },
    );
  const q = useQuery({
    queryKey: ['admin-users', applied, role],
    queryFn: () => api<{ data: Me[]; role_counts?: Record<RoleFilter, number> }>('/v1/admin/iam/users', { query: { q: applied || undefined, role: role === 'all' ? undefined : role } }),
    placeholderData: (prev) => prev,
  });
  const counts = q.data?.role_counts;
  const rows = q.data?.data ?? [];
  const detailLink = (id: string) => ({ to: `/admin/users/${id}`, state: { from: loc.search } });
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <form
        className="mb-4 flex flex-wrap items-center gap-2"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setParam('q', qstr.trim());
        }}
      >
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-b2b-muted" aria-hidden />
          <Input value={qstr} onChange={(e) => setQ(e.target.value)} placeholder={t.searchPlaceholder} aria-label={t.searchPlaceholder} className="pl-9" />
        </div>
        <Button variant="ink" type="submit">
          {t.search}
        </Button>
        {applied && (
          <Button
            variant="outline-ink"
            type="button"
            onClick={() => {
              setQ('');
              setParam('q', '');
            }}
          >
            {t.clearSearch}
          </Button>
        )}
      </form>
      {/* Chip peran: ikon + jumlah (mengikuti kata kunci); peran kosong diredupkan, tetap bisa dipilih. */}
      <div role="radiogroup" aria-label={t.roleFilter} className="-mt-1 mb-4 flex flex-wrap gap-2">
        {ROLE_FILTERS.map((r) => {
          const Icon = ROLE_ICON[r];
          const n = counts?.[r];
          const on = role === r;
          return (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={on}
              title={t.roleHints[r]}
              onClick={() => setParam('role', r)}
              className={cx(
                'inline-flex h-9 items-center gap-2 border-2 px-3 text-[13px] font-bold transition',
                on ? 'border-b2b-ink bg-b2b-ink text-b2b-on-ink shadow-[3px_3px_0_#F4C21F]' : 'border-b2b-line bg-b2b-card text-b2b-ink hover:border-b2b-ink',
                !on && n === 0 && 'opacity-50',
              )}
            >
              <Icon className="size-4" />
              {t.roleChips[r]}
              {n != null && <span className={cx('min-w-5 px-1 font-label text-xs tabular-nums', on ? 'bg-rave-primary text-rave-ink' : 'bg-b2b-ink/10')}>{n}</span>}
            </button>
          );
        })}
      </div>
      {q.data && (
        <p className="mb-2 text-xs text-b2b-muted" aria-live="polite">
          {applied ? t.resultsFor(rows.length, applied) : t.results(rows.length)}
        </p>
      )}
      <QueryState q={q} empty={q.data && !rows.length ? <Empty title={applied ? t.emptySearch : t.emptyRole} /> : undefined}>
        <Table head={[...t.head]}>
          {rows.map((u) => (
            <tr key={u.id} className="transition hover:bg-b2b-ink/[0.03]">
              <td className="px-4 py-3">
                <Link {...detailLink(u.id)} className="group flex min-w-0 items-center gap-3">
                  <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-full border-2 border-b2b-ink bg-rave-purple">
                    {u.avatar_url ? <img src={u.avatar_url} alt="" className="size-full object-cover" loading="lazy" /> : <span className="font-display text-sm text-rave-primary">{u.display_name.slice(0, 1).toUpperCase()}</span>}
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 font-bold group-hover:underline">
                      <span className="truncate">{u.display_name}</span>
                      {u.verified && <VerifiedBadge size={15} />}
                    </span>
                    <span className="block truncate text-xs text-b2b-muted">{u.email ?? u.phone ?? '—'}</span>
                  </span>
                </Link>
              </td>
              <td className="px-4 py-3">
                <MemberBadge u={u} />
              </td>
              <td className="px-4 py-3">
                <div className="flex flex-wrap gap-1">
                  {u.roles.map((r) => (
                    <Badge key={r}>{t.roleChips[r.toLowerCase()] ?? r}</Badge>
                  ))}
                </div>
              </td>
              <td className="px-4 py-3 text-xs">
                {u.orgs?.length
                  ? u.orgs.map((o) => (
                      <span key={`${o.name}-${o.role}`} className="block">
                        {o.name} <span className="text-b2b-muted">· {t.orgRoles[o.role] ?? o.role}</span>
                      </span>
                    ))
                  : '—'}
              </td>
              <td className="px-4 py-3">
                <VerificationBadge status={u.verification_status ?? 'NONE'} />
              </td>
              <td className="px-4 py-3 whitespace-nowrap">{fmt.date(u.created_at)}</td>
              <td className="px-4 py-3 text-right whitespace-nowrap">
                <div className="flex justify-end gap-2">
                  {sup && <Button size="sm" variant="outline-ink" icon={<Crown />} aria-label={`${t.editMember} · ${u.display_name}`} title={t.editMember} onClick={() => setEditing(u)} />}
                  <Button size="sm" variant="ink" icon={<ArrowRight />} aria-label={`${t.detail} · ${u.display_name}`} title={t.detail} onClick={() => nav(`/admin/users/${u.id}`, { state: { from: loc.search } })} />
                </div>
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      <MemberModal user={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

/** Status verifikasi akun di tabel admin: badge stiker untuk Terverifikasi, pil warna untuk lainnya. */
function VerificationBadge({ status }: { status: string }) {
  const t = useDict('admin').users;
  if (status === 'VERIFIED')
    return (
      <Badge tone="amber" className="!border-rave-ink/40 !bg-rave-primary/25 !text-b2b-ink">
        <VerifiedBadge size={13} /> {t.verification.VERIFIED}
      </Badge>
    );
  return <Badge tone={status === 'PENDING' ? 'blue' : status === 'REJECTED' ? 'red' : 'neutral'}>{t.verification[status] ?? status}</Badge>;
}

type VerificationRow = {
  id: string;
  user_id: string;
  status: string;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
  display_name: string;
  email: string | null;
  verified: boolean;
  snapshot: { id_number_masked?: string | null; full_name?: string; birth_date?: string; gender?: string; bio?: string; socials?: string[]; avatar_url?: string | null; city?: string; email?: string; phone?: string };
};

/** Antrean verifikasi akun (izin users.verify): tinjau data yang diajukan, setujui / tolak (beralasan), cabut badge. */
export function AdminVerifications() {
  const d = useDict('admin');
  const t = d.verifications;
  const [status, setStatus] = useState('PENDING');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-verifications', status], queryFn: () => api<{ data: VerificationRow[] }>('/v1/admin/iam/verifications', { query: { status } }) });
  const age = (b?: string) => {
    if (!b) return null;
    const n = new Date(), x = new Date(b);
    return n.getFullYear() - x.getFullYear() - (n.getMonth() < x.getMonth() || (n.getMonth() === x.getMonth() && n.getDate() < x.getDate()) ? 1 : 0);
  };
  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['admin-verifications'] });
    void qc.invalidateQueries({ queryKey: ['admin-users'] });
  };
  const [pending, setPending] = useState<{ kind: 'reject' | 'revoke'; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setPending(null);
      reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const decide = (id: string, approve: boolean, reason?: string) =>
    run(() => api(`/v1/admin/iam/verifications/${id}/decision`, { body: { approve, reason } }), approve ? t.approved : t.rejected);
  const revoke = (userId: string, reason: string) => run(() => api(`/v1/admin/iam/users/${userId}/verification/revoke`, { body: { reason } }), t.revoked);
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={d.common.filterStatus} className="w-full sm:w-44">
            {['PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'CANCELLED'].map((st) => (
              <option key={st} value={st}>
                {t.status[st]}
              </option>
            ))}
          </Select>
        }
      />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((v) => {
            const sn = v.snapshot ?? {};
            const a = age(sn.birth_date);
            return (
              <tr key={v.id} className="align-top">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-full border-2 border-b2b-ink bg-rave-purple">
                      {sn.avatar_url ? <img src={sn.avatar_url} alt="" className="size-full object-cover" /> : <span className="font-display text-lg text-rave-primary">{(v.display_name ?? '?').slice(0, 1)}</span>}
                    </span>
                    <div className="min-w-0">
                      <p className="flex items-center gap-1.5 font-bold">
                        {v.display_name}
                        {v.verified && <VerifiedBadge size={14} />}
                      </p>
                      <p className="text-xs text-b2b-muted">{v.email}</p>
                    </div>
                  </div>
                </td>
                <td className="max-w-sm px-4 py-3 text-xs leading-relaxed">
                  <p className="text-sm font-bold">{sn.full_name}</p>
                  <p>
                    {sn.birth_date ? `${fmt.date(sn.birth_date)}${a != null ? ` · ${t.age(a)}` : ''}` : '—'} · {sn.gender ? (t.genders[sn.gender] ?? sn.gender) : '—'} · {sn.city ?? '—'}
                  </p>
                  {sn.bio && <p className="mt-1 text-b2b-muted italic">“{sn.bio}”</p>}
                  {!!sn.socials?.length && (
                    <p className="mt-1 flex flex-wrap gap-x-2">
                      {sn.socials.map((url) => (
                        <a key={url} href={url} target="_blank" rel="noreferrer noopener" className="truncate font-semibold text-rave-accent underline-offset-2 hover:underline">
                          {url.replace(/^https?:\/\/(www\.)?/, '')}
                        </a>
                      ))}
                    </p>
                  )}
                </td>
                <td className="px-4 py-3 font-mono text-xs">
                  <p>{sn.email ?? '—'}</p>
                  <p>{sn.phone ?? '—'}</p>
                  {sn.id_number_masked && <p className="mt-1 text-b2b-muted">NIK {sn.id_number_masked}</p>}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">{fmt.dateTime(v.created_at)}</td>
                <td className="px-4 py-3">
                  <Badge tone={v.status === 'APPROVED' ? 'green' : v.status === 'PENDING' ? 'blue' : v.status === 'CANCELLED' ? 'neutral' : 'red'}>{t.status[v.status] ?? v.status}</Badge>
                  {v.reason && <p className="mt-1 max-w-48 text-xs text-b2b-muted">{v.reason}</p>}
                </td>
                <td className="px-4 py-3 text-right whitespace-nowrap">
                  {v.status === 'PENDING' && (
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="ink" onClick={() => decide(v.id, true)}>
                        {t.approve}
                      </Button>
                      <Button size="sm" variant="outline-ink" onClick={() => setPending({ kind: 'reject', id: v.id })}>
                        {t.reject}
                      </Button>
                    </div>
                  )}
                  {v.status === 'APPROVED' && v.verified && (
                    <Button size="sm" variant="outline-ink" onClick={() => setPending({ kind: 'revoke', id: v.user_id })}>
                      {t.revoke}
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      </QueryState>
      <ReasonDialog
        open={!!pending}
        title={pending?.kind === 'revoke' ? t.revokeTitle : t.rejectTitle}
        body={pending?.kind === 'revoke' ? t.revokeBody : t.rejectBody}
        confirmLabel={pending?.kind === 'revoke' ? t.revoke : t.reject}
        danger
        busy={busy}
        onClose={() => setPending(null)}
        onSubmit={(r) => pending && (pending.kind === 'revoke' ? revoke(pending.id, r) : decide(pending.id, false, r))}
      />
    </div>
  );
}

export function AdminAudit() {
  const t = useDict('admin').audit;
  const q = useQuery({ queryKey: ['audit'], queryFn: () => api<{ data: any[]; unavailable?: string[] }>('/v1/admin/iam/audit-logs/all') });
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <Table head={[...t.head]}>
          {q.data?.data.map((l) => (
            <tr key={l.id} className="align-top">
              <td className="px-4 py-2.5 whitespace-nowrap">{fmt.dateTime(l.created_at)}</td>
              <td className="px-4 py-2.5 font-mono text-xs">{l.actor_id ? String(l.actor_id).slice(0, 8) + '…' : 'system'}</td>
              <td className="px-4 py-2.5 font-semibold">
                {l.action}
                {l.service && <span className="rave-label ml-2 text-xs text-b2b-muted">{l.service}</span>}
                {l.ip && <span className="block font-mono text-xs font-normal text-b2b-muted">{l.ip}</span>}
              </td>
              <td className="px-4 py-2.5 text-xs">
                {l.entity}
                {l.entity_id && <span className="block font-mono text-b2b-muted">{String(l.entity_id).slice(0, 13)}</span>}
              </td>
              <td className="max-w-md truncate px-4 py-2.5 font-mono text-xs text-b2b-muted" title={l.data ? JSON.stringify(l.data) : ''}>
                {l.data ? JSON.stringify(l.data) : '—'}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
    </div>
  );
}
