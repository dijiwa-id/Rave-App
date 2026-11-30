import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, BadgeCheck, Check, Gift, Mail, Receipt, TriangleAlert } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { localeTag, useDict } from '@/lib/i18n';
import type { BillingCycle } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import { confirmDialog, cx, Skeleton, toast } from '@/components/ui';
import {
  maxYearlySavingPct,
  planAction,
  premiumState,
  priceView,
  SUBSCRIPTION_SETTINGS_PATH,
  trialOffered,
  type PlanAction,
  type PremiumPlan,
  type PremiumPlanCard,
} from '@/lib/premium';
import { CheckoutDialog } from './Checkout';
import { PayDialog, PaymentReturn, usePremiumError, usePremiumMe, usePremiumPlans, usePremiumRefresh } from './shared';

/** Tombol bergaya halaman marketing (diteruskan dari Premium.tsx agar tidak ada impor melingkar). */
export interface MarketingButtons {
  primary: string;
  ghost: string;
  primarySm: string;
  ghostSm: string;
}

const ORDER: PremiumPlan[] = ['STUDENT', 'INDIVIDUAL', 'DUO'];
const loginUrl = (next: string) => `/login?next=${encodeURIComponent(next)}`;

/**
 * Keadaan halaman /premium saat penjualan dibuka: katalog + kelayakan, status saya, siklus terpilih, dialog checkout,
 * dan aksi masa coba. Parameter `?plan=&cycle=` (setelah login) membuka checkout otomatis; `?trial=1` menawarkan masa coba.
 */
export function usePremiumFlow() {
  const plans = usePremiumPlans();
  const me = usePremiumMe();
  const token = useAuth((s) => !!s.accessToken);
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const [cycle, setCycle] = useState<BillingCycle>(params.get('cycle') === 'MONTHLY' ? 'MONTHLY' : 'YEARLY');
  const [checkout, setCheckout] = useState<{ plan: PremiumPlan; cycle: BillingCycle; mode: 'checkout' | 'schedule' } | null>(null);
  const [trialBusy, setTrialBusy] = useState(false);
  const d = useDict('premium');
  const errText = usePremiumError();
  const refresh = usePremiumRefresh();
  const cat = plans.data ?? null;
  const sub = me.data?.subscription ?? null;

  function choose(plan: PremiumPlan, c: BillingCycle = cycle) {
    if (!cat) return;
    const a = planAction(cat.eligibility, sub, plan, c);
    if (a.kind === 'login') return nav(loginUrl(`/premium?plan=${plan}&cycle=${c}`));
    if (a.kind === 'student_required') return nav('/app/settings?student=1#subscription');
    if (a.kind === 'checkout' || a.kind === 'schedule') setCheckout({ plan, cycle: c, mode: a.kind });
  }
  async function startTrial() {
    if (!token) return nav(loginUrl('/premium?trial=1'));
    const days = cat?.trial_days ?? 0;
    const ok = await confirmDialog({ title: d.trial.confirmTitle, body: d.trial.confirmBody(days), confirmLabel: d.trial.confirm });
    if (!ok) return;
    setTrialBusy(true);
    try {
      const r = await api<{ member_until: string }>('/v1/premium/trial', { method: 'POST' });
      toast.success(d.trial.started(fmt.date(r.member_until)));
      await refresh();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setTrialBusy(false);
    }
  }

  // Kembali dari login dengan pilihan paket / masa coba → lanjutkan sekali, lalu bersihkan URL.
  const wantPlan = params.get('plan') as PremiumPlan | null;
  const wantTrial = params.get('trial') === '1';
  const ready = !!cat && (!token || (!!cat.eligibility && !me.isLoading));
  useEffect(() => {
    if (!ready || !token || (!wantPlan && !wantTrial)) return;
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        n.delete('plan');
        n.delete('cycle');
        n.delete('trial');
        return n;
      },
      { replace: true },
    );
    if (!cat!.enabled) return;
    if (wantPlan && ORDER.includes(wantPlan)) choose(wantPlan, params.get('cycle') === 'MONTHLY' ? 'MONTHLY' : 'YEARLY');
    else if (wantTrial && trialOffered(cat!.eligibility)) void startTrial();
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  return { plans, me, cat, sub, cycle, setCycle, checkout, setCheckout, choose, startTrial, trialBusy, token };
}
export type PremiumFlow = ReturnType<typeof usePremiumFlow>;

/** CTA hero saat penjualan dibuka (masa coba / langganan / kelola). */
export function OpenHeroCta({ flow, btn, trial }: { flow: PremiumFlow; btn: MarketingButtons; trial: string }) {
  const d = useDict('premium').page;
  const seePlans = useDict('public').premium.seePlans;
  const premium = useAuth((s) => s.user?.premium);
  if (premium)
    return (
      <div className="mt-9 flex flex-wrap justify-center gap-3">
        <Link to={SUBSCRIPTION_SETTINGS_PATH} className={btn.primary}>
          {d.manage} <ArrowRight className="size-4 transition group-hover:translate-x-1" />
        </Link>
        <a href="#paket" className={btn.ghost}>
          {seePlans}
        </a>
      </div>
    );
  const showTrial = !flow.token ? !!trial : trialOffered(flow.cat?.eligibility);
  return (
    <div className="mt-9 flex flex-wrap justify-center gap-3">
      {showTrial && trial ? (
        <button type="button" onClick={() => void flow.startTrial()} disabled={flow.trialBusy} className={btn.primary}>
          <Gift className="size-4" /> {d.startTrial(trial)}
        </button>
      ) : (
        <a href="#paket" className={btn.primary}>
          {d.subscribe} <ArrowRight className="size-4 transition group-hover:translate-x-1" />
        </a>
      )}
      <a href="#paket" className={btn.ghost}>
        {seePlans}
      </a>
    </div>
  );
}

/** Pita status di atas paket: tagihan menunggu, masa tenggang, masa coba aktif, undangan Duo dari tautan email. */
export function PremiumStatusBanner({ flow }: { flow: PremiumFlow }) {
  const d = useDict('premium');
  const [params] = useSearchParams();
  const duoId = params.get('duo');
  const [paying, setPaying] = useState(false);
  const me = flow.me.data;
  const kind = premiumState(me);
  const pending = me?.pending_order?.invoice?.status === 'PENDING' ? me.pending_order : null;
  const invite = duoId ? me?.duo?.invitations.find((i) => i.id === duoId) : null;
  const box = 'mx-auto mb-8 flex max-w-4xl flex-wrap items-center justify-between gap-3 border-2 border-rave-ink px-4 py-3 shadow-[4px_4px_0_#0b0a0c]';
  const linkBtn = 'inline-flex min-h-11 items-center gap-2 border-2 border-rave-ink bg-rave-primary px-4 text-sm font-bold text-rave-on-primary hover:bg-rave-primary-hover';
  let content: React.ReactNode = null;
  if (duoId && !flow.token)
    content = (
      <div className={cx(box, 'bg-rave-purple/40')}>
        <p className="flex min-w-0 items-start gap-2 text-sm text-white">
          <Mail className="mt-0.5 size-4 shrink-0" /> <span>{d.page.duoInviteBody}</span>
        </p>
        <Link to={loginUrl(`/app/settings?duo=${encodeURIComponent(duoId)}#subscription`)} className={linkBtn}>
          {d.page.loginToAccept}
        </Link>
      </div>
    );
  else if (duoId && me)
    content = (
      <div className={cx(box, 'bg-rave-purple/40')}>
        <p className="flex min-w-0 items-start gap-2 text-sm text-white">
          <Mail className="mt-0.5 size-4 shrink-0" /> <span>{invite ? d.page.duoInvite(invite.owner_name) : d.duo.notFound}</span>
        </p>
        <Link to={`/app/settings?duo=${encodeURIComponent(duoId)}#subscription`} className={linkBtn}>
          {d.page.seeInvite}
        </Link>
      </div>
    );
  else if (pending)
    content = (
      <div className={cx(box, kind === 'grace' ? 'bg-amber-500/20' : 'bg-white/[0.06]')}>
        <p className="flex min-w-0 items-start gap-2 text-sm text-white">
          {kind === 'grace' ? <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-300" /> : <Receipt className="mt-0.5 size-4 shrink-0" />}
          <span>
            <strong className="font-bold">{kind === 'grace' ? d.page.youAreGrace : d.page.pendingInvoice}</strong>
            <span className="block text-white/70">
              {d.plan[pending.plan]} · {d.cycle[pending.cycle]} · {fmt.idr(pending.total)}
            </span>
          </span>
        </p>
        <button type="button" className={linkBtn} onClick={() => setPaying(true)}>
          {d.page.payPending}
        </button>
      </div>
    );
  else if (kind === 'trial' && me?.membership?.member_until)
    content = (
      <div className={cx(box, 'bg-white/[0.06]')}>
        <p className="flex items-center gap-2 text-sm font-bold text-white">
          <BadgeCheck className="size-4 shrink-0 text-rave-primary-text" /> {d.page.youAreTrial(fmt.date(me.membership.member_until))}
        </p>
      </div>
    );
  return (
    <>
      <div aria-live="polite">{content}</div>
      {paying && pending?.invoice && (
        <PayDialog
          invoice={pending.invoice}
          plan={pending.plan}
          title={d.manage.pendingTitle[pending.kind]}
          summary={<p className="text-sm text-white">{d.manage.pendingBody(d.plan[pending.plan], d.cycle[pending.cycle])} · {fmt.idr(pending.total)}</p>}
          returnPath="/premium"
          onClose={() => setPaying(false)}
        />
      )}
      <PaymentReturn />
    </>
  );
}

function CycleToggle({ value, onChange, savePct }: { value: BillingCycle; onChange: (c: BillingCycle) => void; savePct: number }) {
  const d = useDict('premium');
  return (
    <div role="radiogroup" aria-label={d.cycleAria} className="mx-auto mt-8 flex w-fit border-2 border-rave-ink bg-black/40 p-1 shadow-[4px_4px_0_#0b0a0c]">
      {(['MONTHLY', 'YEARLY'] as const).map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          onClick={() => onChange(c)}
          className={cx('flex min-h-11 items-center gap-2 px-4 text-sm font-bold transition', value === c ? 'bg-rave-paper text-rave-ink' : 'text-white/70 hover:text-white')}
        >
          {d.cycle[c]}
          {c === 'YEARLY' && savePct > 0 && <span className={cx('px-1.5 py-0.5 text-[11px] font-black', value === c ? 'bg-rave-primary text-rave-on-primary' : 'bg-rave-primary/30 text-white')}>{d.save(savePct)}</span>}
        </button>
      ))}
    </div>
  );
}

function ctaLabel(a: PlanAction, plan: string, d: ReturnType<typeof useDict<'premium'>>, studentPending: boolean) {
  switch (a.kind) {
    case 'login':
      return d.page.choose(plan);
    case 'current':
      return d.page.current;
    case 'schedule':
      return d.page.schedule;
    case 'student_required':
      return studentPending ? d.page.verifyPending : d.page.verifyFirst;
    case 'blocked':
      return d.page.choose(plan);
    default:
      return d.page.choose(plan);
  }
}

function OpenPlanCard({ card, cycle, flow, items, popular, btn }: { card: PremiumPlanCard; cycle: BillingCycle; flow: PremiumFlow; items: string[]; popular: boolean; btn: MarketingButtons }) {
  const d = useDict('premium');
  const pub = useDict('public').premium;
  const v = priceView(card, cycle);
  const a = planAction(flow.cat?.eligibility, flow.sub, card.plan, cycle);
  const label = d.plan[card.plan];
  const studentPending = flow.cat?.eligibility?.student.status === 'PENDING';
  const mine = flow.sub?.entitled && flow.sub.plan === card.plan;
  return (
    <article className={cx('rave-taped relative flex h-full flex-col rounded-none p-6 md:p-7', popular ? 'rave-glass-strong' : 'rave-glass', mine && 'ring-2 ring-rave-primary')}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-4xl uppercase">{label}</h3>
        {popular && <span className="rave-sticker rave-label bg-rave-primary px-2.5 py-1 !text-[10px] text-rave-on-primary [--sticker-r:6deg]">{pub.mostPopular}</span>}
      </div>
      <p className="mt-1 text-sm text-white/60">{d.page.seats(card.seats)}</p>
      <p className="mt-6 flex items-baseline gap-1">
        <span className="text-sm font-bold text-white/60">Rp</span>
        <span className="font-display text-5xl leading-none tabular-nums">{v.perMonth.toLocaleString(localeTag())}</span>
        <span className="text-sm text-white/55">{d.perMonth}</span>
      </p>
      <p className="mt-1 min-h-10 text-xs text-white/65">
        {cycle === 'YEARLY' ? d.billedYearly(fmt.idr(v.total)) : d.billedMonthly} · {d.inclVat}
        {v.saving > 0 && <span className="block font-bold text-rave-primary-text">{d.saveAmount(fmt.idr(v.saving))}</span>}
      </p>
      <ul className="mt-5 flex-1 space-y-3 border-t border-white/15 pt-5">
        {items.map((i) => (
          <li key={i} className="flex gap-2.5 text-sm text-white/85">
            <Check className="size-4 shrink-0 text-rave-primary-text" aria-hidden /> {i}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => flow.choose(card.plan)}
        disabled={a.kind === 'current' || a.kind === 'blocked' || !flow.cat}
        className={cx('mt-7 w-full disabled:cursor-not-allowed disabled:opacity-60', popular ? btn.primarySm : btn.ghostSm)}
      >
        {ctaLabel(a, label, d, studentPending)}
      </button>
      {a.kind === 'blocked' && <p className="mt-2 text-xs text-amber-200">{a.detail}</p>}
      {a.kind === 'login' && <p className="mt-2 text-center text-xs text-white/50">{d.page.loginToSubscribe}</p>}
    </article>
  );
}

/** Paket saat penjualan dibuka: toggle siklus (hemat tahunan dari katalog), kartu paket, pita masa coba. */
export function OpenPlans({ flow, itemsFor, btn, trial }: { flow: PremiumFlow; itemsFor: (p: PremiumPlan) => string[]; btn: MarketingButtons; trial: string }) {
  const d = useDict('premium');
  const cat = flow.cat;
  if (flow.plans.isError && !cat)
    return (
      <div role="alert" className="mx-auto mt-10 max-w-xl border border-red-500/30 bg-red-500/10 p-4 text-center text-sm">
        <p className="text-red-300">{d.page.loadFailed}</p>
        <button type="button" className="mt-2 min-h-11 font-bold underline" onClick={() => flow.plans.refetch()}>
          {d.page.retry}
        </button>
      </div>
    );
  return (
    <>
      <CycleToggle value={flow.cycle} onChange={flow.setCycle} savePct={cat ? maxYearlySavingPct(cat.plans) : 0} />
      <div className="mt-10 grid items-stretch gap-5 md:grid-cols-3" aria-busy={!cat || undefined}>
        {!cat
          ? ORDER.map((p) => <Skeleton key={p} className="h-[30rem]" />)
          : ORDER.map((p) => {
              const card = cat.plans.find((x) => x.plan === p);
              if (!card) return null;
              return (
                <div key={p} className={cx(p === 'INDIVIDUAL' && 'order-first md:order-none')}>
                  <OpenPlanCard card={card} cycle={flow.cycle} flow={flow} items={itemsFor(p)} popular={p === 'INDIVIDUAL'} btn={btn} />
                </div>
              );
            })}
      </div>
      {trial && (!flow.token || trialOffered(cat?.eligibility)) && (
        <div className="mx-auto mt-8 flex max-w-4xl flex-wrap items-center justify-between gap-4 border-2 border-dashed border-white/25 px-5 py-4">
          <div className="min-w-0">
            <p className="font-display text-2xl uppercase">{d.page.trialTitle(trial)}</p>
            <p className="mt-1 max-w-2xl text-sm text-white/65">{d.page.trialBody}</p>
          </div>
          <button type="button" onClick={() => void flow.startTrial()} disabled={flow.trialBusy} className={btn.ghostSm}>
            <Gift className="size-4" /> {d.page.startTrial(trial)}
          </button>
        </div>
      )}
      {flow.checkout && cat && (
        <CheckoutDialog
          cat={cat}
          plan={flow.checkout.plan}
          cycle={flow.checkout.cycle}
          mode={flow.checkout.mode}
          currentEnd={flow.sub?.current_period_end ?? null}
          onClose={() => flow.setCheckout(null)}
        />
      )}
    </>
  );
}

