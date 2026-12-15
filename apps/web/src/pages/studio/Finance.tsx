import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmt } from '@/lib/api';
import type { OrgClaim, Payout, PayoutStatus, Wallet } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import { setting, usePlatformConfig } from '@/lib/platform';
import { Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Stat, toast } from '@/components/ui';
import { Empty, QueryState, Table, useCurrentArtist } from '@/components/b2b/common';
import { useDict } from '@/lib/i18n';

const PAYOUT_TONE: Record<PayoutStatus, 'amber' | 'blue' | 'green' | 'red' | 'neutral'> = {
  PENDING_APPROVAL: 'amber',
  REQUESTED: 'blue',
  PROCESSING: 'blue',
  COMPLETED: 'green',
  FAILED: 'red',
  REJECTED: 'red',
};

/** Wallet penerima (REQ-PAY-02): saldo per sumber + penarikan ke rekening terverifikasi. */
export function WalletPanel({ parties, title: titleProp }: { parties: { id: string; name: string; role?: string }[]; title?: string }) {
  const t = useDict('b2b').studio.finance;
  const SOURCE: Record<string, string> = t.sources;
  const title = titleProp ?? t.title;
  const [partyId, setPartyId] = useState(parties[0]?.id);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['wallet', partyId], queryFn: () => api<Wallet>(`/v1/finance/wallets/${partyId}`), enabled: !!partyId });
  // Minimum penarikan dari Super Admin (`payout.min_amount_idr`, juga ditegakkan finance).
  const minPayout = setting<number>(usePlatformConfig(), 'payout.min_amount_idr', 50_000);
  const payouts = q.data?.payouts ?? [];
  const [payout, setPayout] = useState<null | { amount: number; bank: string; number: string; holder: string }>(null);
  const [busy, setBusy] = useState(false);
  const party = parties.find((p) => p.id === partyId);
  const canPayout = !party?.role || ['OWNER', 'FINANCE'].includes(party.role);
  async function submit() {
    setBusy(true);
    try {
      const r = await api<Payout>('/v1/finance/payouts', {
        body: { party_id: partyId, amount: payout!.amount, bank_account: { bank: payout!.bank, number: payout!.number, holder: payout!.holder } },
        idempotencyKey: true,
      });
      // Beri tahu bila penarikan menunggu persetujuan (dual control) atau tertahan masa tunggu rekening baru.
      if (r.status === 'PENDING_APPROVAL') toast.info(t.payoutPending);
      else if (r.hold_until && new Date(r.hold_until).getTime() > Date.now()) toast.info(t.payoutHeld(fmt.dateTime(r.hold_until)));
      else toast.success(t.payoutRequested);
      setPayout(null);
      qc.invalidateQueries({ queryKey: ['wallet', partyId] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  const b = q.data?.balances;
  return (
    <div>
      <PageHeader
        title={title}
        subtitle={t.subtitle}
        actions={
          <>
            {parties.length > 1 && (
              <Select value={partyId} onChange={(e) => setPartyId(e.target.value)} aria-label={t.partyAria} className="w-full sm:w-56">
                {parties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            )}
            <Button variant="ink" disabled={!b?.total || !canPayout} onClick={() => setPayout({ amount: b?.total ?? 0, bank: 'BCA', number: '', holder: party?.name ?? '' })}>
              {t.withdraw}
            </Button>
          </>
        }
      />
      <QueryState q={q}>
        {b && (
          <div className="space-y-6">
            {(q.data?.bank_account?.review_status === 'needs_review' || q.data?.bank_account?.review_status === 'rejected') && (
              <div role="status" className="border border-amber-500 bg-amber-50 p-3 text-sm font-semibold text-amber-900">
                {q.data.bank_account.review_status === 'rejected' ? t.bankRejected : q.data.bank_account.review_reason === 'organization' ? t.bankPendingOrg : t.bankPending}
              </div>
            )}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
              <Stat label={t.total} value={fmt.idrShort(b.total)} />
              {Object.entries(SOURCE).map(([k, l]) => (
                <Stat key={k} label={l} value={fmt.idrShort((b as any)[k])} />
              ))}
            </div>
            {payouts.length > 0 && (
              <Card title={t.payouts}>
                <Table head={[t.payoutHead.date, t.payoutHead.amount, t.payoutHead.status, t.payoutHead.note]}>
                  {payouts.map((p) => {
                    const held = p.status === 'REQUESTED' && p.hold_until && new Date(p.hold_until).getTime() > Date.now();
                    return (
                      <tr key={p.id}>
                        <td className="px-4 py-2.5 whitespace-nowrap">{fmt.dateTime(p.created_at)}</td>
                        <td className="px-4 py-2.5 font-bold tabular-nums">{fmt.idr(Number(p.amount))}</td>
                        <td className="px-4 py-2.5">
                          <Badge tone={PAYOUT_TONE[p.status]}>{t.payoutStatus[p.status]}</Badge>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-b2b-muted">
                          {p.status === 'REQUESTED' && (p.bank_review === 'needs_review' || p.bank_review === 'rejected') ? t.heldReview : held ? t.heldUntil(fmt.dateTime(p.hold_until!)) : p.status === 'REJECTED' ? p.decision_note : p.status === 'COMPLETED' && p.completed_at ? fmt.dateTime(p.completed_at) : ''}
                        </td>
                      </tr>
                    );
                  })}
                </Table>
              </Card>
            )}
            <Card title={t.history}>
              {!q.data!.transactions.length ? (
                <Empty title={t.emptyTitle} body={t.emptyBody} />
              ) : (
                <Table head={[t.head.date, t.head.source, t.head.description, t.head.amount]}>
                  {q.data!.transactions.map((tx) => (
                    <tr key={tx.id}>
                      <td className="px-4 py-2.5 whitespace-nowrap">{fmt.dateTime(tx.created_at)}</td>
                      <td className="px-4 py-2.5">{SOURCE[tx.source] ?? tx.source}</td>
                      <td className="px-4 py-2.5">{tx.description}</td>
                      <td className={`px-4 py-2.5 text-right font-bold tabular-nums ${tx.amount < 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                        {tx.amount < 0 ? '− ' : '+ '}
                        {fmt.idr(Math.abs(tx.amount))}
                      </td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}
      </QueryState>
      <Modal open={!!payout} onClose={() => setPayout(null)} title={t.withdraw}>
        {payout && (
          <div className="space-y-3">
            <Field label={t.amount} hint={t.min(fmt.idr(minPayout))}>
              <Input type="number" min={minPayout} max={b?.total} value={payout.amount} onChange={(e) => setPayout({ ...payout, amount: Number(e.target.value) })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t.bank}>
                <Select value={payout.bank} onChange={(e) => setPayout({ ...payout, bank: e.target.value })}>
                  {['BCA', 'Mandiri', 'BNI', 'BRI', 'CIMB Niaga', 'Permata', 'BSI', 'Jago'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </Select>
              </Field>
              <Field label={t.accountNumber}>
                <Input required inputMode="numeric" value={payout.number} onChange={(e) => setPayout({ ...payout, number: e.target.value })} />
              </Field>
            </div>
            <Field label={t.accountHolder}>
              <Input value={payout.holder} onChange={(e) => setPayout({ ...payout, holder: e.target.value })} />
            </Field>
            <p className="text-xs text-b2b-muted">{t.holderNote}</p>
            <Button variant="ink" loading={busy} disabled={!payout.number || payout.amount < minPayout} onClick={submit}>
              {t.submit}
            </Button>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default function StudioFinance() {
  const artist = useCurrentArtist()!;
  const user = useAuth((s) => s.user);
  const mgmt = (user?.orgs ?? []).filter((o: OrgClaim) => o.type === 'MANAGEMENT');
  return <WalletPanel parties={[{ id: artist.id, name: artist.name, role: artist.role }, ...mgmt.map((m) => ({ id: m.id, name: m.name, role: m.role }))]} />;
}
