import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { CalendarClock, Crown, FileDown, Receipt, TriangleAlert } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { downloadAuthed } from '@/lib/download';
import { useDict } from '@/lib/i18n';
import { usePricing } from '@/lib/pricing';
import { Button, Dialog, DialogButton, Skeleton, Tabs, cx, toast, useTabParam, type TabDef } from '@/components/ui';
import { DEFAULT_SUBSCRIPTION_SUB, SUBSCRIPTION_SUBS, type SubscriptionSub } from '@/lib/fanTabs';
import { PREMIUM_KEYS, premiumState, type PremiumMe, type PremiumOrder } from '@/lib/premium';
import { PayDialog, PaymentReturn, usePremiumError, usePremiumMe, usePremiumRefresh } from './shared';
import { StudentVerification } from './StudentVerification';
import { DuoPanel } from './DuoPanel';

const RETURN = '/app/settings#subscription';
const ORDER_TONE: Record<PremiumOrder['status'], string> = {
  PENDING: 'border-amber-400/60 text-amber-200',
  PAID: 'border-rave-primary/70 text-rave-primary-text',
  EXPIRED: 'border-white/20 text-rave-muted',
  VOID: 'border-white/20 text-rave-muted',
};
const LINK = 'inline-flex min-h-11 items-center gap-1.5 font-bold text-rave-primary-text underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rave-primary';

/**
 * Pengaturan fan → "Langganan" (docs/API.md §6c): status Premium, tagihan menunggu/perpanjangan (bayar), perubahan paket
 * terjadwal (batalkan), hentikan/lanjutkan perpanjangan, verifikasi pelajar, Duo, dan riwayat tagihan.
 */
export function SubscriptionPanel() {
  const d = useDict('premium');
  const m = d.manage;
  const me = usePremiumMe();
  const [params] = useSearchParams();
  const highlight = params.get('duo');
  const [paying, setPaying] = useState<PremiumOrder | null>(null);
  // Sub-tab di dalam tab Langganan Settings; param `sub` agar tak bentrok dengan `tab` milik Settings.
  const [sub, setSub] = useTabParam<SubscriptionSub>('sub', SUBSCRIPTION_SUBS, DEFAULT_SUBSCRIPTION_SUB);

  if (me.isLoading)
    return (
      <div className="space-y-3" aria-busy>
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-full max-w-md" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  if (me.error && !me.data)
    return (
      <div role="alert" className="border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm">
        <p className="font-semibold text-red-400">{m.loadFailed}</p>
        <p className="mt-1 text-rave-muted">{(me.error as Error).message}</p>
        <Button variant="outline" size="sm" className="mt-3 h-11" loading={me.isFetching} onClick={() => me.refetch()}>
          {m.retry}
        </Button>
      </div>
    );
  const data = me.data!;
  const pending = data.pending_order?.invoice?.status === 'PENDING' ? data.pending_order : null;
  const isDuoPlan = data.subscription?.entitled ? data.subscription.plan === 'DUO' : data.membership?.member_type === 'DUO';
  const showDuo = !!data.duo && (data.duo.role !== null || data.duo.invitations.length > 0 || isDuoPlan || !!highlight);
  return (
    <div className="space-y-6">
      <Tabs
        tone="fan"
        label={m.subLabel}
        value={sub}
        onChange={(id, opts) => setSub(id as SubscriptionSub, undefined, opts)}
        tabs={
          [
            // keepMounted: draf alasan/kode verifikasi pelajar & undangan Duo tidak hilang saat pindah sub-tab.
            { id: 'paket', label: m.subPlan, keepMounted: true, render: () => (<div className="space-y-6">
      <StatusBlock me={data} onPay={() => pending && setPaying(pending)} />
      {pending && (
        <div className={cx('flex flex-wrap items-center justify-between gap-3 border px-4 py-3', premiumState(data) === 'grace' ? 'border-amber-400/60 bg-amber-400/10' : 'border-white/15 bg-white/[0.03]')}>
          <div className="min-w-0">
            <p className="flex items-center gap-2 font-bold text-white">
              <Receipt className="size-4 shrink-0" aria-hidden /> {m.pendingTitle[pending.kind]}
            </p>
            <p className="text-sm text-rave-muted">
              {m.pendingBody(d.plan[pending.plan], d.cycle[pending.cycle])} · <span className="font-bold text-white tabular-nums">{fmt.idr(pending.total)}</span> · {d.checkout.dueBy(fmt.dateTime(pending.invoice!.due_at))}
            </p>
          </div>
          <Button variant="primary" className="h-11" onClick={() => setPaying(pending)}>
            {d.page.payNow}
          </Button>
        </div>
      )}
      {showDuo && (
        <div className="border-t border-white/[0.07] pt-5">
          <DuoPanel duo={data.duo!} memberUntil={data.membership?.member_until ?? null} isDuoPlan={isDuoPlan} highlight={highlight} />
        </div>
      )}
      <div className="border-t border-white/[0.07] pt-5">
        <StudentVerification />
      </div>
</div>) },
            { id: 'riwayat', label: m.subHistory, badge: pending ? 1 : undefined, render: () => <History onPay={setPaying} /> },
          ] satisfies TabDef[]
        }
      />
      {paying?.invoice && (
        <PayDialog
          invoice={paying.invoice}
          plan={paying.plan}
          title={m.pendingTitle[paying.kind]}
          summary={
            <p className="text-sm text-white">
              {m.pendingBody(d.plan[paying.plan], d.cycle[paying.cycle])} · <span className="font-bold tabular-nums">{fmt.idr(paying.total)}</span>
            </p>
          }
          returnPath={RETURN}
          closeTo="settings"
          onClose={() => setPaying(null)}
        />
      )}
      <PaymentReturn closeTo="settings" />
    </div>
  );
}

function StatusBlock({ me, onPay }: { me: PremiumMe; onPay: () => void }) {
  const d = useDict('premium');
  const m = d.manage;
  const t = usePricing();
  const errText = usePremiumError();
  const refresh = usePremiumRefresh();
  const [busy, setBusy] = useState<string | null>(null);
  const [stopOpen, setStopOpen] = useState(false);
  const [reason, setReason] = useState('');
  const kind = premiumState(me);
  const sub = me.subscription;
  const mem = me.membership;
  const [title, body] = m.state[kind];
  const planType = sub?.entitled ? sub.plan : mem?.member_type && mem.member_type !== 'FREE' ? mem.member_type : null;

  async function run(tag: string, fn: () => Promise<unknown>, ok: string) {
    if (busy) return;
    setBusy(tag);
    try {
      await fn();
      toast.success(ok);
      await refresh();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  }
  const detail =
    kind === 'active' && sub?.current_period_end
      ? m.renewsOn(fmt.date(sub.current_period_end))
      : kind === 'ending' && sub?.current_period_end
        ? m.endsOn(fmt.date(sub.current_period_end))
        : kind === 'grace' && sub?.grace_until
          ? m.graceUntil(fmt.date(sub.grace_until))
          : kind === 'trial' && mem?.member_until
            ? `${body} ${m.trialEnds(fmt.date(mem.member_until))}`
            : kind === 'granted' && mem?.member_until
              ? m.grantedUntil(fmt.date(mem.member_until))
              : kind === 'duo_member'
                ? m.duoMemberBody(me.duo?.owner?.display_name ?? '—', fmt.date(mem?.member_until))
                : body;
  const until = sub?.entitled ? (sub.status === 'PAST_DUE' ? sub.grace_until : sub.current_period_end) : mem?.active ? mem.member_until : null;
  const grace = kind === 'grace';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className={cx('grid size-11 shrink-0 place-items-center border-2 border-rave-ink', kind === 'free' ? 'bg-white/10 text-rave-muted' : grace ? 'bg-amber-400 text-rave-ink' : 'bg-rave-primary text-rave-on-primary')} aria-hidden>
            {grace ? <TriangleAlert className="size-5" /> : <Crown className="size-5" />}
          </span>
          <div className="min-w-0" aria-live="polite">
            <p className="font-display text-2xl leading-none text-white uppercase">
              {title}
              {planType && kind !== 'free' && kind !== 'duo_member' && <span className="text-rave-primary-text"> · {d.plan[planType]}</span>}
            </p>
            <p className="mt-1 text-sm text-rave-muted">{detail}</p>
          </div>
        </div>
      </div>

      {(sub?.entitled || (mem?.active && until)) && (
        <dl className="grid grid-cols-2 gap-3 @[560px]:grid-cols-3">
          {planType && (
            <div className="border border-white/10 px-3 py-2">
              <dt className="text-xs font-bold tracking-wide text-rave-muted uppercase">{m.plan}</dt>
              <dd className="font-bold text-white">{d.plan[planType]}</dd>
            </div>
          )}
          {sub?.entitled && (
            <div className="border border-white/10 px-3 py-2">
              <dt className="text-xs font-bold tracking-wide text-rave-muted uppercase">{m.cycle}</dt>
              <dd className="font-bold text-white">{d.cycle[sub.cycle]}</dd>
            </div>
          )}
          {until && (
            <div className="border border-white/10 px-3 py-2">
              <dt className="text-xs font-bold tracking-wide text-rave-muted uppercase">{m.activeUntil}</dt>
              <dd className="font-bold text-white tabular-nums">{fmt.date(until)}</dd>
            </div>
          )}
        </dl>
      )}

      {sub?.entitled && sub.next_plan && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-white">
          <CalendarClock className="size-4 shrink-0 text-rave-primary-text" aria-hidden />
          {m.scheduled(d.plan[sub.next_plan], d.cycle[sub.next_cycle ?? sub.cycle], fmt.date(sub.current_period_end))}
          <button type="button" className={LINK} disabled={!!busy} onClick={() => void run('undo', () => api('/v1/premium/scheduled-change', { method: 'DELETE' }), m.undone)}>
            {m.undoSchedule}
          </button>
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {grace && me.pending_order?.invoice?.status === 'PENDING' && (
          <Button variant="primary" className="h-11" onClick={onPay}>
            {d.page.payNow}
          </Button>
        )}
        {sub?.entitled && sub.auto_renew && (
          <Button variant="outline" className="h-11" disabled={!!busy} onClick={() => setStopOpen(true)}>
            {m.stopRenew}
          </Button>
        )}
        {kind === 'ending' && (
          <Button variant="primary" className="h-11" loading={busy === 'resume'} onClick={() => void run('resume', () => api('/v1/premium/resume', { method: 'POST' }), m.resumed)}>
            {m.resume}
          </Button>
        )}
        {(kind === 'active' || kind === 'ending' || kind === 'grace') && (
          <Link to="/premium#paket" className={cx(LINK, 'px-2')}>
            {m.changePlan}
          </Link>
        )}
        {(kind === 'free' || kind === 'trial' || kind === 'granted') && (
          <Link to={kind === 'free' && t.open && me.trial?.available && t.trial ? '/premium?trial=1' : '/premium#paket'} className="rave-btn inline-flex h-11 items-center justify-center gap-2 border-2 border-rave-ink bg-rave-primary px-4 font-label text-[12px] font-bold tracking-[0.08em] text-rave-on-primary uppercase hover:bg-rave-primary-hover">
            <Crown className="size-4" /> {kind === 'free' && t.open && me.trial?.available && t.trial ? m.tryFree(t.trial) : m.seePlans}
          </Link>
        )}
      </div>

      <Dialog
        open={stopOpen}
        onClose={() => setStopOpen(false)}
        title={m.stopTitle}
        tone="danger"
        alert
        initialFocus="[data-cancel]"
        footer={
          <>
            <DialogButton data-cancel onClick={() => setStopOpen(false)}>
              {d.checkout.close}
            </DialogButton>
            <DialogButton
              variant="danger"
              disabled={!!busy}
              onClick={async () => {
                setStopOpen(false);
                await run('stop', () => api('/v1/premium/cancel', { body: { reason: reason.trim() || undefined } }), grace ? m.endedNow : m.stopped);
                setReason('');
              }}
            >
              {grace ? m.stopGraceConfirm : m.stopConfirm}
            </DialogButton>
          </>
        }
      >
        <p>{grace ? m.stopBodyGrace : m.stopBody(fmt.date(sub?.current_period_end))}</p>
        <label className="mt-4 block">
          <span className="mb-1.5 block text-xs font-bold tracking-wide text-rave-muted uppercase">
            {m.stopReason} <span className="font-normal normal-case">· {m.stopReasonHint}</span>
          </span>
          <textarea className="settings-input min-h-20" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
      </Dialog>
    </div>
  );
}

/** Unduh invoice PDF satu tagihan (dirender server; bahasa mengikuti Accept-Language). */
function InvoicePdfButton({ order }: { order: PremiumOrder }) {
  const h = useDict('premium').manage.history;
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={cx(LINK, 'ml-auto')}
      aria-label={h.invoicePdfLabel(fmt.date(order.created_at))}
      aria-busy={busy}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await downloadAuthed(`/v1/premium/orders/${order.id}/invoice.pdf`);
        } catch (e) {
          toast.error(e);
        } finally {
          setBusy(false);
        }
      }}
    >
      <FileDown className="size-4" aria-hidden />
      {busy ? h.invoicePdfBusy : h.invoicePdf}
    </button>
  );
}

function History({ onPay }: { onPay: (o: PremiumOrder) => void }) {
  const d = useDict('premium');
  const h = d.manage.history;
  const q = useInfiniteQuery({
    queryKey: PREMIUM_KEYS.orders,
    queryFn: ({ pageParam }) => api<{ data: PremiumOrder[]; next_before: string | null }>('/v1/premium/orders', { query: { limit: 10, before: pageParam ?? undefined } }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before,
    staleTime: 30_000,
  });
  const rows = q.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div>
      <h3 className="sr-only">{h.title}</h3>
      {q.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : q.error && !q.data ? (
        <p role="alert" className="text-sm text-red-300">
          {(q.error as Error).message}{' '}
          <button type="button" className="min-h-11 font-bold underline" onClick={() => q.refetch()}>
            {d.manage.retry}
          </button>
        </p>
      ) : !rows.length ? (
        <div className="border border-dashed border-white/15 px-4 py-6 text-center text-sm text-rave-muted">
          <p className="font-bold text-white">{h.empty}</p>
          <p className="mt-1">{d.manage.historyEmptyBody}</p>
          <Link to="/premium#paket" className={cx(LINK, 'mt-2')}>
            {d.manage.seePlans}
          </Link>
        </div>
      ) : (
        <>
          <ul className="divide-y divide-white/[0.07] border border-white/10">
            {rows.map((o) => (
              <li key={o.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate font-bold text-white">
                    {h.kind[o.kind]} · {d.plan[o.plan]} · {d.cycle[o.cycle]}
                  </p>
                  <p className="text-xs text-rave-muted tabular-nums">
                    {fmt.date(o.created_at)}
                    {o.period_start && o.period_end ? ` · ${h.period} ${fmt.date(o.period_start)} – ${fmt.date(o.period_end)}` : ''}
                  </p>
                </div>
                <div className="text-right">
                  <p className="font-bold text-white tabular-nums">{fmt.idr(o.total)}</p>
                  <p className="text-xs text-rave-subtle tabular-nums">{h.vat(fmt.idr(o.ppn))}</p>
                </div>
                <div className="col-span-2 flex flex-wrap items-center gap-3">
 <span className={cx('rave-label border px-1.5 py-0.5 ', ORDER_TONE[o.status])}>{h.orderStatus[o.status]}</span>
                  {o.status === 'PENDING' && o.invoice?.status === 'PENDING' && (
                    <button type="button" className={LINK} onClick={() => onPay(o)}>
                      {h.pay}
                    </button>
                  )}
                  <InvoicePdfButton order={o} />
                </div>
              </li>
            ))}
          </ul>
          {q.hasNextPage && (
            <Button variant="outline" size="sm" className="mt-3 h-11" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
              {h.more}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
