import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, fmt } from '@/lib/api';
import { localeTag, useDict } from '@/lib/i18n';
import { Dialog, DialogButton, toast } from '@/components/ui';
import { PREMIUM_KEYS, type PremiumCatalog, type PremiumCheckoutResult, type PremiumMe, type PremiumPlan, type PremiumInvoice } from '@/lib/premium';
import type { BillingCycle } from '@/lib/types';
import { ActivationResult, InvoicePay, SummaryLine, usePremiumError, usePremiumRefresh, waitForActivation } from './shared';

type Phase = { kind: 'review' } | { kind: 'pay'; invoice: PremiumInvoice } | { kind: 'activating' } | { kind: 'success'; me: PremiumMe } | { kind: 'slow' };

const pct = (n: number) => `${n.toLocaleString(localeTag(), { maximumFractionDigits: 1 })}%`;

/**
 * Checkout Premium: ringkasan harga (termasuk PPN) → `POST /v1/premium/checkout` (Idempotency-Key tetap selama dialog
 * terbuka — klik ganda/coba ulang tidak membuat tagihan ganda) → bayar invoice → tunggu aktivasi → sukses.
 * Paket/siklus lain saat langganan aktif = dijadwalkan ke periode berikutnya (tanpa pembayaran sekarang).
 */
export function CheckoutDialog({ cat, plan, cycle, mode, currentEnd, onClose }: { cat: PremiumCatalog; plan: PremiumPlan; cycle: BillingCycle; mode: 'checkout' | 'schedule'; currentEnd: string | null; onClose: () => void }) {
  const d = useDict('premium');
  const c = d.checkout;
  const qc = useQueryClient();
  const errText = usePremiumError();
  const refresh = usePremiumRefresh();
  const key = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'review' });
  const card = cat.plans.find((p) => p.plan === plan)!;
  const q = card.quotes[cycle];
  const label = d.plan[plan];
  const schedule = mode === 'schedule';
  // Sisa masa member (masa coba / pemberian) tidak hangus: masa baru dimulai setelahnya.
  const m = cat.eligibility?.membership;
  const carry = !schedule && m?.active && m.member_until && new Date(m.member_until).getTime() > Date.now() && m.member_source !== 'DUO' ? m.member_until : null;

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<PremiumCheckoutResult>('/v1/premium/checkout', { body: { plan, cycle }, idempotencyKey: key.current });
      if (r.scheduled) {
        toast.success(c.scheduled);
        await qc.invalidateQueries({ queryKey: PREMIUM_KEYS.all });
        onClose();
        return;
      }
      if (r.invoice) setPhase({ kind: 'pay', invoice: r.invoice });
      void qc.invalidateQueries({ queryKey: PREMIUM_KEYS.me });
    } catch (e) {
      setError(errText(e));
      // Galat validasi/konflik: key baru agar percobaan berikutnya (setelah keadaan berubah) tidak memutar ulang galat lama.
      key.current = crypto.randomUUID();
    } finally {
      setBusy(false);
    }
  }
  async function paid() {
    setPhase({ kind: 'activating' });
    const me = await waitForActivation(plan);
    await refresh();
    setPhase(me ? { kind: 'success', me } : { kind: 'slow' });
  }

  const title = phase.kind === 'success' ? c.successTitle : phase.kind === 'pay' ? c.payTitle : schedule ? c.scheduleTitle(label) : c.title(label);
  return (
    <Dialog
      open
      onClose={onClose}
      kicker={c.kicker}
      title={title}
      footer={
        phase.kind === 'review' ? (
          <>
            <DialogButton onClick={onClose}>{d.checkout.close}</DialogButton>
            <DialogButton variant="primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void confirm()} data-autofocus>
              {schedule ? c.confirmSchedule : c.confirm}
            </DialogButton>
          </>
        ) : undefined
      }
    >
      {phase.kind === 'review' && (
        <div className="space-y-4">
          {schedule ? (
            <p>{c.scheduleBody(fmt.date(currentEnd))}</p>
          ) : (
            <dl className="space-y-2 border border-white/10 bg-black/25 p-4 text-sm">
              <SummaryLine k={c.plan} v={`${label} · ${d.cycle[cycle]}`} />
              {q.discount > 0 && (
                <>
                  <SummaryLine k={c.listPrice} v={fmt.idr(q.list_price)} />
                  <SummaryLine k={c.yearlyDiscount} v={`− ${fmt.idr(q.discount)}`} />
                </>
              )}
              <div className="border-t border-dashed border-white/15 pt-2">
                <SummaryLine k={c.total} v={fmt.idr(q.total)} strong />
              </div>
              <p className="text-right text-xs text-rave-muted">{c.vatIncluded(pct(q.ppn_pct), fmt.idr(q.ppn))}</p>
            </dl>
          )}
          {!schedule && <p className="text-xs leading-relaxed text-rave-muted">{c.terms(cat.checkout_hours, cat.renewal_reminder_days)}</p>}
          {carry && <p className="border-l-2 border-rave-primary bg-white/[0.04] px-3 py-2 text-xs text-white/80">{c.startsAfter(fmt.date(carry))}</p>}
          {plan === 'DUO' && <p className="text-xs text-rave-muted">{c.duoNote}</p>}
          {error && (
            <p role="alert" className="border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
              {error}
            </p>
          )}
        </div>
      )}
      {phase.kind === 'pay' && (
        <div className="space-y-4">
          <dl className="space-y-1 border border-white/10 bg-black/25 p-4 text-sm">
            <SummaryLine k={`${label} · ${d.cycle[cycle]}`} v={fmt.idr(phase.invoice.amount)} strong />
          </dl>
          <p className="text-xs text-rave-muted">{c.dueBy(fmt.dateTime(phase.invoice.due_at))}</p>
          <InvoicePay invoice={phase.invoice} returnPath="/premium" onPaid={() => void paid()} />
        </div>
      )}
      {(phase.kind === 'activating' || phase.kind === 'success' || phase.kind === 'slow') && <ActivationResult phase={phase} onClose={onClose} />}
    </Dialog>
  );
}
