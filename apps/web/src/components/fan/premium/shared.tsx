import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Clock, ShieldCheck } from 'lucide-react';
import SlideCommit from '@/components/reactbits/SlideCommit';
import { api, fmt, forceRefresh } from '@/lib/api';
import { returnUrl, useCheckoutInfo, useInvoiceSync } from '@/lib/payment';
import { useDict } from '@/lib/i18n';
import type { Me } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import { Dialog, DialogButton, Spinner, cx, toast } from '@/components/ui';
import { paymentApplied, PREMIUM_KEYS, premiumErrorText, SUBSCRIPTION_SETTINGS_PATH, type PremiumCatalog, type PremiumInvoice, type PremiumMe, type PremiumPlan } from '@/lib/premium';

/** Status langganan pengguna (`GET /v1/premium/me`). */
export function usePremiumMe(enabled = true) {
  const uid = useAuth((s) => s.user?.id);
  return useQuery({ queryKey: [...PREMIUM_KEYS.me, uid], queryFn: () => api<PremiumMe>('/v1/premium/me'), enabled: enabled && !!uid, staleTime: 30_000 });
}

/** Katalog paket + kelayakan (token opsional → kunci memuat id pengguna agar tidak tertukar antarakun). */
export function usePremiumPlans() {
  const uid = useAuth((s) => s.user?.id ?? null);
  return useQuery({ queryKey: [...PREMIUM_KEYS.plans, uid], queryFn: () => api<PremiumCatalog>('/v1/premium/plans'), staleTime: 60_000 });
}

/** Token lama membawa klaim `premium` lama: segarkan token + profil setelah status member berubah. */
export async function refreshMe() {
  await forceRefresh().catch(() => false);
  const me = await api<Me>('/v1/me').catch(() => null);
  if (me) useAuth.getState().setUser(me);
}

/** Tunggu iam menerapkan pembayaran (biasanya < 3 dtk); `true` bila sudah berlaku. */
export async function waitForActivation(plan: PremiumPlan | null, tries = 12): Promise<PremiumMe | null> {
  let last: PremiumMe | null = null;
  for (let i = 0; i < tries; i++) {
    last = await api<PremiumMe>('/v1/premium/me').catch(() => last);
    const target = plan ?? last?.subscription?.plan ?? null;
    if (last && target && paymentApplied(last, target)) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

/** Pesan galat Premium (detail server → kamus per kode → cadangan). */
export function usePremiumError() {
  const e = useDict('premium').errors;
  return (err: unknown) => premiumErrorText(err, e, e.generic);
}

/** Muat ulang semua data Premium + profil pengguna. */
export function usePremiumRefresh() {
  const qc = useQueryClient();
  return async () => {
    await refreshMe();
    await qc.invalidateQueries({ queryKey: PREMIUM_KEYS.all });
  };
}

const METHODS = ['QRIS', 'VA', 'EWALLET', 'CARD'] as const;

/**
 * Bayar satu invoice Premium (tema gelap fan): penyedia aktif dari Platform → Integrasi — Midtrans → halaman Snap
 * (kembali ke `returnPath?invoice=<id>`), sandbox dev → simulasi geser-untuk-bayar.
 */
export function InvoicePay({ invoice, returnPath, onPaid }: { invoice: PremiumInvoice; returnPath: string; onPaid: () => void }) {
  const dict = useDict('premium');
  const d = dict.pay;
  const [method, setMethod] = useState<(typeof METHODS)[number]>('QRIS');
  const gw = useCheckoutInfo(invoice, () => returnUrl(invoice.id, returnPath));
  const errText = usePremiumError();
  if (invoice.status !== 'PENDING') return <p className="border border-white/15 p-4 text-sm text-rave-muted">{d.expired}</p>;
  if (gw.isLoading)
    return (
      <p className="flex items-center justify-center gap-2 py-6 text-sm text-rave-muted" role="status">
        <Spinner className="size-4" /> {d.preparing}
      </p>
    );
  if (gw.isError)
    return (
      <div role="alert" className="border border-red-500/30 bg-red-500/10 p-4 text-sm">
        <p className="text-red-300">{errText(gw.error)}</p>
        <button type="button" className="mt-2 min-h-11 font-bold underline" onClick={() => gw.refetch()}>
          {dict.page.retry}
        </button>
      </div>
    );
  if (gw.data?.provider === 'midtrans')
    return (
      <div className="space-y-3">
        <a href={gw.data.redirect_url} className="flex h-12 w-full items-center justify-center gap-2 border-2 border-rave-ink bg-rave-primary text-sm font-black text-rave-on-primary transition hover:bg-rave-primary-hover">
          <ShieldCheck className="size-4" /> {d.payNow} · {fmt.idr(invoice.amount)}
        </a>
        <p className="text-xs leading-relaxed text-rave-muted">{d.gatewayNote}</p>
        {gw.data.mode === 'sandbox' && <p className="text-xs font-bold text-amber-300">{d.gatewaySandbox}</p>}
      </div>
    );
  if (gw.data && !gw.data.simulate) return <p className="border border-white/15 p-4 text-sm text-rave-muted">{d.unavailable}</p>;
  return (
    <div className="space-y-4">
      <fieldset>
        <legend className="mb-2 text-sm font-bold text-white">{d.method}</legend>
        <div className="grid grid-cols-2 gap-2">
          {METHODS.map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setMethod(v)}
              aria-pressed={method === v}
              className={cx('min-h-11 border px-3 py-2 text-sm font-bold', method === v ? 'border-rave-primary bg-rave-primary/10 text-rave-primary-text' : 'border-white/20 text-white hover:border-white/50')}
            >
              {d.methods[v]}
            </button>
          ))}
        </div>
        {method === 'VA' && invoice.va_number && (
          <p className="mt-2 text-xs text-rave-muted">
            {d.vaNumber} <span className="font-mono text-white">{invoice.va_number}</span>
          </p>
        )}
      </fieldset>
      <div className="flex justify-center overflow-hidden">
        <SlideCommit
          label={d.slide(fmt.idrShort(invoice.amount))}
          doneLabel={d.paid}
          errorLabel={d.failed}
          onConfirm={() => api(`/v1/finance/invoices/${invoice.id}/simulate-pay`, { body: { method }, idempotencyKey: `pay-${invoice.id}` })}
          onDone={onPaid}
          onError={(e) => toast.error(errText(e))}
          width={300}
          handleColor="#8A2F3F"
          successColor="#8A2F3F"
        />
      </div>
      <p className="flex items-start gap-2 text-xs text-rave-muted">
        <ShieldCheck className="size-4 shrink-0 text-rave-primary-text" /> {d.sandboxNote}
      </p>
    </div>
  );
}

type Phase = { kind: 'pay' } | { kind: 'activating' } | { kind: 'success'; me: PremiumMe } | { kind: 'slow' };

/** Hasil aktivasi setelah bayar: sukses (paket & masa berlaku) atau "butuh sebentar lagi". */
export function ActivationResult({ phase, onClose, closeTo }: { phase: Exclude<Phase, { kind: 'pay' }>; onClose: () => void; closeTo?: 'app' | 'settings' }) {
  const d = useDict('premium');
  const c = d.checkout;
  if (phase.kind === 'activating')
    return (
      <p className="flex items-center gap-3 py-6 text-sm text-white" role="status" aria-live="polite">
        <Spinner className="size-5" /> {c.activating}
      </p>
    );
  const me = phase.kind === 'success' ? phase.me : null;
  const plan = me?.membership?.member_type && me.membership.member_type !== 'FREE' ? d.plan[me.membership.member_type] : '';
  return (
    <div className="space-y-4" role="status" aria-live="polite">
      <p className="flex items-start gap-3 text-base text-white">
        {me ? <BadgeCheck className="size-6 shrink-0 text-rave-primary-text" /> : <Clock className="size-6 shrink-0 text-rave-muted" />}
        <span>{me ? c.successBody(plan, fmt.date(me.subscription?.current_period_end ?? me.membership?.member_until)) : c.successSlow}</span>
      </p>
      <div className="flex flex-wrap justify-end gap-2.5">
        {closeTo !== 'settings' && (
          <Link to={SUBSCRIPTION_SETTINGS_PATH} onClick={onClose} className="inline-flex h-10 min-w-24 items-center justify-center border-2 border-white/20 px-4 text-sm font-bold text-white hover:border-white/50">
            {c.manage}
          </Link>
        )}
        {closeTo === 'settings' ? (
          <DialogButton variant="primary" onClick={onClose}>
            {c.close}
          </DialogButton>
        ) : (
          <Link to="/app" onClick={onClose} className="rave-btn inline-flex h-10 min-w-24 items-center justify-center border-2 border-rave-ink bg-rave-primary px-4 text-sm font-bold text-rave-on-primary hover:bg-rave-primary-hover">
            {c.startListening}
          </Link>
        )}
      </div>
    </div>
  );
}

/** Dialog bayar invoice Premium yang sudah ada (tagihan menunggu / perpanjangan) → aktivasi → hasil. */
export function PayDialog({ invoice, plan, title, kicker, summary, returnPath, closeTo, onClose }: { invoice: PremiumInvoice; plan: PremiumPlan | null; title: ReactNode; kicker?: ReactNode; summary?: ReactNode; returnPath: string; closeTo?: 'app' | 'settings'; onClose: () => void }) {
  const d = useDict('premium').checkout;
  const [phase, setPhase] = useState<Phase>({ kind: 'pay' });
  const refresh = usePremiumRefresh();
  async function paid() {
    setPhase({ kind: 'activating' });
    const me = await waitForActivation(plan);
    await refresh();
    setPhase(me ? { kind: 'success', me } : { kind: 'slow' });
  }
  return (
    <Dialog open onClose={onClose} kicker={kicker ?? d.kicker} title={phase.kind === 'success' ? d.successTitle : title}>
      {phase.kind === 'pay' ? (
        <div className="space-y-4">
          {summary}
          <p className="text-xs text-rave-muted">{d.dueBy(fmt.dateTime(invoice.due_at))}</p>
          <InvoicePay invoice={invoice} returnPath={returnPath} onPaid={() => void paid()} />
        </div>
      ) : (
        <ActivationResult phase={phase} onClose={onClose} closeTo={closeTo} />
      )}
    </Dialog>
  );
}

/**
 * Kembali dari halaman bayar Midtrans (`?invoice=<id>`): tarik status dari penyedia (sync), tunggu aktivasi,
 * tampilkan hasil. Parameter dihapus dari URL saat ditutup.
 */
export function PaymentReturn({ closeTo }: { closeTo?: 'app' | 'settings' }) {
  const [params, setParams] = useSearchParams();
  const invoiceId = params.get('invoice');
  const d = useDict('premium');
  const [phase, setPhase] = useState<Exclude<Phase, { kind: 'pay' }> | { kind: 'checking' } | { kind: 'failed' }>({ kind: 'checking' });
  const refresh = usePremiumRefresh();
  const started = useRef(false);
  const state = useInvoiceSync(invoiceId, (inv) => {
    if (inv.status !== 'PAID' || started.current) return;
    started.current = true;
    setPhase({ kind: 'activating' });
    void waitForActivation(null).then(async (me) => {
      await refresh();
      setPhase(me ? { kind: 'success', me } : { kind: 'slow' });
    });
  });
  useEffect(() => {
    if (state === 'EXPIRED' || state === 'FAILED' || state === 'PENDING') setPhase((p) => (p.kind === 'checking' ? { kind: 'failed' } : p));
  }, [state]);
  if (!invoiceId) return null;
  const close = () =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        n.delete('invoice');
        return n;
      },
      { replace: true },
    );
  return (
    <Dialog open onClose={close} kicker={d.checkout.kicker} title={phase.kind === 'success' ? d.checkout.successTitle : d.checkout.payTitle}>
      {phase.kind === 'checking' ? (
        <p className="flex items-center gap-3 py-6 text-sm text-white" role="status" aria-live="polite">
          <Spinner className="size-5" /> {d.pay.confirming}
        </p>
      ) : phase.kind === 'failed' ? (
        <div className="space-y-4">
          <p className="text-sm text-white" role="alert">
            {state === 'PENDING' ? d.pay.notConfirmed : d.pay.expired}
          </p>
          <div className="flex justify-end">
            <DialogButton onClick={close}>{d.checkout.close}</DialogButton>
          </div>
        </div>
      ) : (
        <ActivationResult phase={phase} onClose={close} closeTo={closeTo} />
      )}
    </Dialog>
  );
}

/** Kotak ringkasan harga di dialog (baris kiri-kanan). */
export function SummaryLine({ k, v, strong }: { k: ReactNode; v: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className={strong ? 'font-bold text-white' : 'text-rave-muted'}>{k}</dt>
      <dd className={cx('tabular-nums', strong ? 'text-lg font-extrabold text-white' : 'font-semibold text-white')}>{v}</dd>
    </div>
  );
}
