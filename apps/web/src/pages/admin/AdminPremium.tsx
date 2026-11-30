import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Crown, ExternalLink, FileText, GraduationCap, Settings2 } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { serviceHref } from '@/lib/raveServices';
import { can, isSuperAdmin, useAuth } from '@/stores/auth';
import { Badge, Button, Card, Input, Modal, PageHeader, Select, Stat, toast } from '@/components/ui';
import { Empty, QueryState, Table } from '@/components/b2b/common';
import { DetailNotice, DetailSection, KV, MiniStat, ModalActions, ReasonDialog, StatStrip } from '@/components/b2b/AdminDetail';
import type { PremiumMe, PremiumPlan, PremiumStatus, PremiumStudent, PremiumSubscription, MemberSource } from '@/lib/premium';

type Dict = ReturnType<typeof useDict<'premium'>>;
const STATUS_TONE: Record<PremiumStatus, 'green' | 'amber' | 'neutral' | 'red'> = { ACTIVE: 'green', PAST_DUE: 'amber', EXPIRED: 'neutral', CANCELLED: 'red' };
const ORDER_TONE = { PENDING: 'amber', PAID: 'green', EXPIRED: 'neutral', VOID: 'neutral' } as const;
const STUDENT_TONE: Record<string, 'green' | 'blue' | 'red' | 'neutral' | 'amber'> = { PENDING: 'blue', APPROVED: 'green', REJECTED: 'red', CANCELLED: 'neutral', REVOKED: 'red', EXPIRED: 'neutral', NONE: 'neutral' };

interface AdminSubRow extends PremiumSubscription {
  display_name: string | null;
  email: string | null;
  paid_orders: number;
  lifetime_value: number;
  cancel_reason: string | null;
}
interface AdminSummary {
  active: number;
  past_due: number;
  cancel_scheduled: number;
  churn_30d: number;
  mrr: number;
  revenue_30d: number;
  by_plan: Record<PremiumPlan, number>;
}
interface StudentRow {
  id: string;
  user_id: string;
  display_name: string;
  email: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'REVOKED';
  institution: string;
  document_type: string | null;
  document_size: number | null;
  has_document: boolean;
  reason: string | null;
  valid_until: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

const thisMonth = () => {
  const d = new Date(Date.now() + 7 * 3600_000); // WIB
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** Back Office → Premium: langganan fan, MRR, pendapatan per periode (izin finance.view / billing.manage). */
export function AdminPremium() {
  const d = useDict('premium');
  const t = d.admin.subs;
  const user = useAuth((s) => s.user);
  const [status, setStatus] = useState<'ALL' | PremiumStatus>('ALL');
  const [plan, setPlan] = useState<'ALL' | PremiumPlan>('ALL');
  const q = useQuery({
    queryKey: ['admin-premium', status, plan],
    queryFn: () => api<{ summary: AdminSummary; data: AdminSubRow[] }>('/v1/admin/premium/subscriptions', { query: { status, plan, limit: 300 } }),
    staleTime: 30_000,
  });
  const s = q.data?.summary;
  return (
    <div>
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <>
            {can(user, 'membership.verify') && (
              <Link to="/admin/premium/students">
                <Button variant="outline-ink" size="sm" icon={<GraduationCap className="size-4" />}>
                  {t.students}
                </Button>
              </Link>
            )}
            {isSuperAdmin(user) && (
              <Link to={serviceHref('subscription')}>
                <Button variant="outline-ink" size="sm" icon={<Settings2 className="size-4" />}>
                  {t.settings}
                </Button>
              </Link>
            )}
          </>
        }
      />
      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-6">
        <Stat label={t.mrr} value={s ? fmt.idrShort(s.mrr) : '—'} hint={s ? t.byPlan(s.by_plan.INDIVIDUAL ?? 0, s.by_plan.STUDENT ?? 0, s.by_plan.DUO ?? 0) : undefined} />
        <Stat label={t.active} value={s ? fmt.num(s.active) : '—'} />
        <Stat label={t.pastDue} value={s ? fmt.num(s.past_due) : '—'} />
        <Stat label={t.cancelScheduled} value={s ? fmt.num(s.cancel_scheduled) : '—'} />
        <Stat label={t.churn} value={s ? fmt.num(s.churn_30d) : '—'} />
        <Stat label={t.revenue30} value={s ? fmt.idrShort(s.revenue_30d) : '—'} />
      </div>
      <div className="mb-6">
        <RevenueCard d={d} />
      </div>
      <Card
        title={
          <span className="flex items-center gap-2">
            <Crown className="size-4" /> {t.title}
          </span>
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label={t.statusLabel} className="h-8 w-40 text-xs" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
              {(['ALL', 'ACTIVE', 'PAST_DUE', 'EXPIRED', 'CANCELLED'] as const).map((k) => (
                <option key={k} value={k}>
                  {t.status[k]}
                </option>
              ))}
            </Select>
            <Select aria-label={t.planLabel} className="h-8 w-36 text-xs" value={plan} onChange={(e) => setPlan(e.target.value as typeof plan)}>
              {(['ALL', 'INDIVIDUAL', 'STUDENT', 'DUO'] as const).map((k) => (
                <option key={k} value={k}>
                  {t.planFilter[k]}
                </option>
              ))}
            </Select>
          </div>
        }
      >
        <QueryState q={q}>
          {!q.data?.data.length ? (
            <p className="text-sm text-b2b-muted">{t.empty}</p>
          ) : (
            <Table head={[t.col.user, t.col.plan, t.col.status, t.col.period, t.col.renew, t.col.ltv]}>
              {q.data.data.map((r) => (
                <tr key={r.user_id} className="align-top">
                  <td className="px-4 py-3">
                    <Link to={`/admin/users/${r.user_id}?tab=premium`} className="font-semibold hover:underline">
                      {r.display_name ?? r.user_id.slice(0, 8)}
                    </Link>
                    {r.email && <span className="block text-xs text-b2b-muted">{r.email}</span>}
                    {r.cancel_reason && <span className="mt-1 block max-w-64 text-xs text-b2b-muted italic">{t.cancelReason(r.cancel_reason)}</span>}
                  </td>
                  <td className="px-4 py-3">
                    <span className="font-semibold">{d.plan[r.plan]}</span>
                    <span className="block text-xs text-b2b-muted">{d.cycle[r.cycle]}</span>
                    {r.next_plan && <span className="block text-xs text-b2b-muted">→ {d.admin.user.nextPlan(d.plan[r.next_plan], d.cycle[r.next_cycle ?? r.cycle])}</span>}
                  </td>
                  <td className="px-4 py-3">
                    <Badge tone={STATUS_TONE[r.status]}>{t.status[r.status]}</Badge>
                    {r.status === 'PAST_DUE' && r.grace_until && <span className="block text-xs text-amber-700">→ {fmt.date(r.grace_until)}</span>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap tabular-nums">{fmt.date(r.current_period_end)}</td>
                  <td className="px-4 py-3">{r.entitled && r.auto_renew ? t.autoRenew : t.noRenew}</td>
                  <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                    {fmt.idr(r.lifetime_value)}
                    <span className="block text-xs text-b2b-muted">{t.paidOrders(r.paid_orders)}</span>
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </QueryState>
      </Card>
    </div>
  );
}

function RevenueCard({ d }: { d: Dict }) {
  const t = d.admin.revenue;
  const [period, setPeriod] = useState(thisMonth());
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
  const q = useQuery({
    queryKey: ['admin-premium-revenue', period],
    queryFn: () => api<{ period: string; cash_dpp: number; recognized_dpp: number; orders_overlapping: number }>('/v1/admin/premium/revenue', { query: { period } }),
    enabled: valid,
    staleTime: 60_000,
  });
  return (
    <Card
      title={t.title}
      action={
        <label className="flex items-center gap-2 text-xs font-bold text-b2b-muted">
          {t.period}
          <Input type="month" className="h-8 w-40 text-xs" value={period} max={thisMonth()} onChange={(e) => setPeriod(e.target.value)} />
        </label>
      }
    >
      {q.error && !q.data ? (
        <p className="text-sm text-red-600" role="alert">
          {t.loadFailed} {(q.error as Error).message}
        </p>
      ) : (
        <StatStrip cols={3}>
          <MiniStat label={t.cash} value={q.data ? fmt.idr(q.data.cash_dpp) : '—'} hint={t.cashHint} />
          <MiniStat label={t.recognized} value={q.data ? fmt.idr(q.data.recognized_dpp) : '—'} hint={t.recognizedHint} />
          <MiniStat label={t.overlapping} value={q.data ? fmt.num(q.data.orders_overlapping) : '—'} />
        </StatStrip>
      )}
      <p className="mt-2 text-xs text-b2b-muted">{t.recognizedHint}</p>
    </Card>
  );
}

/**
 * Penampil bukti pelajar yang aman: berkas diambil dengan token (bukan URL publik), ditampilkan dari blob URL
 * (dicabut saat ditutup), gambar via <img>, PDF via <object>; tidak di-cache (server `no-store`). 410 = bukti dihapus.
 */
function DocumentViewer({ row, onClose }: { row: StudentRow; onClose: () => void }) {
  const t = useDict('premium').admin.students;
  const [state, setState] = useState<{ url: string; type: string } | { error: string } | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    (async () => {
      try {
        const res = await api<Response>(`/v1/admin/premium/student-verifications/${row.id}/document`, { raw: true });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.detail ?? `HTTP ${res.status}`);
        }
        const blob = await res.blob();
        url = URL.createObjectURL(blob);
        if (live) setState({ url, type: blob.type || row.document_type || '' });
      } catch (e) {
        if (live) setState({ error: (e as Error).message });
      }
    })();
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [row.id, row.document_type]);
  return (
    <Modal open onClose={onClose} title={`${t.viewerTitle} · ${row.display_name}`} wide>
      <div className="space-y-3">
        <DetailNotice tone="warn">{t.viewerNote}</DetailNotice>
        <p className="text-sm">
          <span className="font-semibold">{row.institution}</span>
          <span className="text-b2b-muted"> · {fmt.dateTime(row.created_at)}</span>
        </p>
        {!state ? (
          <div className="h-[60vh] animate-pulse border border-b2b-line bg-b2b-bg" aria-busy />
        ) : 'error' in state ? (
          <p role="alert" className="border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700">
            {t.docFailed} {state.error}
          </p>
        ) : state.type === 'application/pdf' ? (
          <object data={state.url} type="application/pdf" className="h-[65vh] w-full border border-b2b-line" aria-label={t.viewerTitle}>
            <p className="p-3 text-sm">{t.pdfFallback}</p>
          </object>
        ) : (
          <div className="grid max-h-[65vh] place-items-center overflow-auto border border-b2b-line bg-b2b-bg p-2">
            <img src={state.url} alt={`${t.viewerTitle} — ${row.display_name}`} className="max-h-[62vh] w-auto max-w-full object-contain" referrerPolicy="no-referrer" />
          </div>
        )}
        {state && 'url' in state && (
          <a href={state.url} target="_blank" rel="noreferrer noopener" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-bold text-rave-accent hover:underline">
            <ExternalLink className="size-4" /> {t.openNewTab}
          </a>
        )}
      </div>
    </Modal>
  );
}

/** Back Office → Verifikasi pelajar (izin membership.verify): antrean, buka bukti, setujui/tolak beralasan. */
export function AdminStudentVerifications() {
  const d = useDict('premium');
  const t = d.admin.students;
  const me = useAuth((s) => s.user);
  const qc = useQueryClient();
  const [status, setStatus] = useState<'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'REVOKED' | 'ALL'>('PENDING');
  const q = useQuery({ queryKey: ['admin-premium-students', status], queryFn: () => api<{ data: StudentRow[] }>('/v1/admin/premium/student-verifications', { query: { status } }) });
  const cat = useQuery({ queryKey: ['premium', 'plans', 'admin'], queryFn: () => api<{ student_verify_months: number }>('/v1/premium/plans'), staleTime: 5 * 60_000 });
  const [viewing, setViewing] = useState<StudentRow | null>(null);
  const [approving, setApproving] = useState<StudentRow | null>(null);
  const [rejecting, setRejecting] = useState<StudentRow | null>(null);
  const [busy, setBusy] = useState(false);
  async function decide(row: StudentRow, approve: boolean, reason?: string) {
    setBusy(true);
    try {
      await api(`/v1/admin/premium/student-verifications/${row.id}/decision`, { body: { approve, reason } });
      toast.success(approve ? t.approved : t.rejected);
      setApproving(null);
      setRejecting(null);
      await qc.invalidateQueries({ queryKey: ['admin-premium-students'] });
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
          <Select aria-label={t.statusLabel} value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="w-44">
            {(['PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'CANCELLED', 'ALL'] as const).map((k) => (
              <option key={k} value={k}>
                {t.status[k]}
              </option>
            ))}
          </Select>
        }
      />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.empty} /> : undefined}>
        <Table head={[t.col.user, t.col.institution, t.col.document, t.col.submitted, t.col.status, t.col.actions]}>
          {q.data?.data.map((r) => {
            const own = r.user_id === me?.id;
            return (
              <tr key={r.id} className="align-top">
                <td className="px-4 py-3">
                  <Link to={`/admin/users/${r.user_id}?tab=premium`} className="font-bold hover:underline">
                    {r.display_name}
                  </Link>
                  {r.email && <p className="text-xs text-b2b-muted">{r.email}</p>}
                </td>
                <td className="max-w-56 px-4 py-3">{r.institution}</td>
                <td className="px-4 py-3">
                  {r.has_document ? (
                    <button type="button" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-bold text-rave-accent hover:underline" onClick={() => setViewing(r)}>
                      <FileText className="size-4" /> {t.view}
                    </button>
                  ) : (
                    <span className="text-xs text-b2b-muted">{t.docGone}</span>
                  )}
                  {r.has_document && r.document_size != null && (
                    <span className="block text-[11px] text-b2b-muted">
                      {r.document_type === 'application/pdf' ? 'PDF' : r.document_type === 'image/png' ? 'PNG' : 'JPG'} · {Math.max(1, Math.round(r.document_size / 1024))} KB
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">{fmt.dateTime(r.created_at)}</td>
                <td className="px-4 py-3">
                  <Badge tone={STUDENT_TONE[r.status] ?? 'neutral'}>{t.status[r.status] ?? r.status}</Badge>
                  {r.valid_until && r.status === 'APPROVED' && <p className="mt-1 text-xs text-b2b-muted">{t.validUntil(fmt.date(r.valid_until))}</p>}
                  {r.reason && <p className="mt-1 max-w-48 text-xs text-b2b-muted">{r.reason}</p>}
                </td>
                <td className="px-4 py-3 text-right whitespace-nowrap">
                  {r.status === 'PENDING' &&
                    (own ? (
                      <span className="text-xs text-b2b-muted">{t.own}</span>
                    ) : (
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="ink" disabled={busy} onClick={() => setApproving(r)}>
                          {t.approve}
                        </Button>
                        <Button size="sm" variant="outline-ink" disabled={busy} onClick={() => setRejecting(r)}>
                          {t.reject}
                        </Button>
                      </div>
                    ))}
                </td>
              </tr>
            );
          })}
        </Table>
      </QueryState>
      {viewing && <DocumentViewer row={viewing} onClose={() => setViewing(null)} />}
      {approving && (
        <Modal open onClose={() => setApproving(null)} title={t.approveTitle(approving.display_name)}>
          <div className="space-y-4">
            <p className="text-sm">{t.approveBody(cat.data?.student_verify_months ?? 12)}</p>
            <p className="text-sm font-semibold">{approving.institution}</p>
            <ModalActions onCancel={() => setApproving(null)} cancelLabel={d.checkout.close}>
              <Button variant="ink" loading={busy} onClick={() => void decide(approving, true)}>
                {t.approve}
              </Button>
            </ModalActions>
          </div>
        </Modal>
      )}
      <ReasonDialog open={!!rejecting} title={t.rejectTitle} body={t.rejectBody} confirmLabel={t.reject} danger busy={busy} onClose={() => setRejecting(null)} onSubmit={(r) => rejecting && void decide(rejecting, false, r)} />
    </div>
  );
}

type AdminPremiumUser = PremiumMe & { user_id: string };

/**
 * Tab "Premium" di detail pengguna admin: keanggotaan & sumbernya, masa coba, verifikasi pelajar (+ cabut, izin
 * membership.verify), Duo, langganan berbayar, dan riwayat tagihan (izin finance.view / billing.manage).
 */
export function PremiumUserPanel({ userId }: { userId: string }) {
  const d = useDict('premium');
  const t = d.admin.user;
  const me = useAuth((s) => s.user);
  const canView = can(me, 'finance.view', 'billing.manage');
  const canVerify = can(me, 'membership.verify');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-premium-user', userId], queryFn: () => api<AdminPremiumUser>(`/v1/admin/premium/users/${userId}`), enabled: canView });
  const [revoking, setRevoking] = useState(false);
  const [busy, setBusy] = useState(false);
  async function revoke(reason: string) {
    setBusy(true);
    try {
      await api<PremiumStudent>(`/v1/admin/premium/student-verifications/users/${userId}/revoke`, { body: { reason } });
      toast.success(t.revoked);
      setRevoking(false);
      await qc.invalidateQueries({ queryKey: ['admin-premium-user', userId] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const revokeBtn = canVerify ? (
    <Button size="sm" variant="outline-ink" disabled={busy} onClick={() => setRevoking(true)}>
      {t.revokeStudent}
    </Button>
  ) : null;
  const dialog = <ReasonDialog open={revoking} title={t.revokeTitle} body={t.revokeBody} confirmLabel={t.revokeStudent} danger busy={busy} onClose={() => setRevoking(false)} onSubmit={(r) => void revoke(r)} />;
  if (!canView)
    return (
      <div className="space-y-4">
        <p className="text-sm text-b2b-muted">{t.noPerm}</p>
        {canVerify && <DetailSection title={t.student}>{revokeBtn}</DetailSection>}
        {dialog}
      </div>
    );
  const data = q.data;
  const m = data?.membership;
  const sub = data?.subscription;
  const st = data?.student;
  const duo = data?.duo;
  const src = (m?.member_source ?? 'NONE') as MemberSource | 'NONE';
  return (
    <QueryState q={q}>
      {data && (
        <div className="grid gap-4 lg:grid-cols-2">
          <DetailSection title={t.membership}>
            <dl>
              <KV k={t.type}>{m ? (m.member_type === 'FREE' ? d.manage.state.free[0] : d.plan[m.member_type]) : null}</KV>
              <KV k={t.source}>{m?.active ? t.sources[src] : '—'}</KV>
              <KV k={t.until}>{m?.active ? (m.unlimited ? t.unlimited : fmt.dateTime(m.member_until)) : '—'}</KV>
              <KV k={t.paidUntil}>{m?.member_paid_until ? fmt.dateTime(m.member_paid_until) : '—'}</KV>
              <KV k={t.trial}>{data.trial ? (data.trial.used ? t.trialUsed(fmt.date(data.trial.ends_at)) : data.trial.available ? t.trialAvailable : t.trialNo(data.trial.reason ?? '—')) : null}</KV>
            </dl>
          </DetailSection>
          <DetailSection title={t.subscription}>
            {sub ? (
              <dl>
                <KV k={d.admin.subs.col.plan}>
                  {d.plan[sub.plan]} · {d.cycle[sub.cycle]}
                </KV>
                <KV k={d.admin.subs.col.status}>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={STATUS_TONE[sub.status]}>{d.admin.subs.status[sub.status]}</Badge>
                    {sub.status === 'PAST_DUE' && sub.grace_until && <span className="text-xs text-amber-700">→ {fmt.date(sub.grace_until)}</span>}
                  </span>
                </KV>
                <KV k={d.admin.subs.col.period}>{fmt.date(sub.current_period_end)}</KV>
                <KV k={d.admin.subs.col.renew}>{sub.entitled && sub.auto_renew ? d.admin.subs.autoRenew : d.admin.subs.noRenew}</KV>
                {sub.next_plan && <KV k="">{t.nextPlan(d.plan[sub.next_plan], d.cycle[sub.next_cycle ?? sub.cycle])}</KV>}
              </dl>
            ) : (
              <p className="text-sm text-b2b-muted">{t.noSubscription}</p>
            )}
          </DetailSection>
          <DetailSection title={t.student} action={st?.verified ? revokeBtn : undefined}>
            {st ? (
              <dl>
                <KV k={d.admin.subs.col.status}>
                  <Badge tone={STUDENT_TONE[st.status] ?? 'neutral'}>{d.student.status[st.status]}</Badge>
                </KV>
                <KV k={d.admin.students.col.institution}>{st.institution}</KV>
                <KV k={t.until}>{st.valid_until ? fmt.date(st.valid_until) : null}</KV>
                {st.rejection_reason && <KV k="">“{st.rejection_reason}”</KV>}
              </dl>
            ) : null}
          </DetailSection>
          <DetailSection title={t.duo}>
            <p className="text-sm">
              {duo?.role === 'OWNER'
                ? duo.member
                  ? t.duoOwnerOf(duo.member.display_name)
                  : t.duoOwnerEmpty
                : duo?.role === 'MEMBER' && duo.owner
                  ? t.duoMemberOf(duo.owner.display_name)
                  : t.noDuo}
            </p>
            {duo?.pending_invite && <p className="mt-1 text-xs text-b2b-muted">{t.duoPending(duo.pending_invite.email)}</p>}
          </DetailSection>
          <DetailSection title={t.history} className="lg:col-span-2">
            {data.orders.length ? (
              <Table head={[d.manage.history.date, d.manage.history.item, d.manage.history.period, d.manage.history.total, d.manage.history.status]}>
                {data.orders.map((o) => (
                  <tr key={o.id}>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums">
                      {fmt.date(o.created_at)}
                      <span className="block text-xs text-b2b-muted">{d.manage.history.kind[o.kind]}</span>
                    </td>
                    <td className="px-4 py-2.5">
                      {d.plan[o.plan]} · {d.cycle[o.cycle]}
                      {o.note && <span className="block text-xs text-b2b-muted">{o.note}</span>}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums">{o.period_start ? `${fmt.date(o.period_start)} – ${fmt.date(o.period_end)}` : '—'}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums">
                      {fmt.idr(o.total)}
                      <span className="block text-[11px] text-b2b-muted">{d.manage.history.vat(fmt.idr(o.ppn))}</span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={ORDER_TONE[o.status]}>{d.manage.history.orderStatus[o.status]}</Badge>
                    </td>
                  </tr>
                ))}
              </Table>
            ) : (
              <p className="text-sm text-b2b-muted">{d.manage.history.empty}</p>
            )}
          </DetailSection>
          {dialog}
        </div>
      )}
    </QueryState>
  );
}

