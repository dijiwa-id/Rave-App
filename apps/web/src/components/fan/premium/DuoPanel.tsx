import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Mail, UserMinus, Users } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { Button, confirmDialog, cx, toast } from '@/components/ui';
import { PREMIUM_KEYS, type PremiumDuo } from '@/lib/premium';
import { usePremiumError, usePremiumRefresh } from './shared';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Premium Duo (Pengaturan → Langganan). Pemilik: undang 1 email, batalkan undangan, cabut anggota. Anggota: keluar.
 * Penerima: daftar undangan untuk email akun (terima/tolak); `highlight` = id dari tautan `?duo=` (disorot & difokus).
 */
export function DuoPanel({ duo, memberUntil, isDuoPlan, highlight }: { duo: PremiumDuo; memberUntil: string | null; isDuoPlan: boolean; highlight: string | null }) {
  const d = useDict('premium').duo;
  const qc = useQueryClient();
  const errText = usePremiumError();
  const refresh = usePremiumRefresh();
  const [email, setEmail] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const ids = { email: useId(), err: useId() };

  async function run(tag: string, fn: () => Promise<unknown>, ok: string, refreshProfile = false) {
    if (busy) return;
    setBusy(tag);
    try {
      const next = await fn();
      if (next && typeof next === 'object' && 'role' in next) qc.setQueriesData({ queryKey: PREMIUM_KEYS.me }, (old: any) => (old ? { ...old, duo: next } : old));
      toast.success(ok);
      if (refreshProfile) await refresh();
      else await qc.invalidateQueries({ queryKey: PREMIUM_KEYS.me });
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const emailOk = EMAIL_RE.test(email.trim());
  const emailErr = touched && !emailOk ? d.emailInvalid : null;
  async function invite() {
    setTouched(true);
    if (!emailOk) return;
    const to = email.trim().toLowerCase();
    await run('invite', () => api<PremiumDuo>('/v1/premium/duo/invite', { body: { email: to } }), d.invited(to));
    setEmail('');
    setTouched(false);
  }
  const ask = (title: string, body: string, confirmLabel: string, danger = true) => confirmDialog({ title, body, confirmLabel, danger });
  const highlighted = highlight ? duo.invitations.find((i) => i.id === highlight) : null;

  return (
    <div className="space-y-3">
      <h3 className="flex items-center gap-2 font-bold text-white">
        <Users className="size-4 text-rave-primary-text" aria-hidden /> {d.title}
      </h3>

      {/* Undangan untuk saya (penerima) */}
      {duo.invitations.length > 0 && (
        <div>
          <p className="mb-2 text-xs font-bold tracking-wide text-rave-muted uppercase">{d.invitationsTitle}</p>
          <ul className="space-y-2">
            {duo.invitations.map((i) => (
              <li key={i.id} className={cx('flex flex-wrap items-center justify-between gap-3 border px-4 py-3', i.id === highlight ? 'border-rave-primary bg-rave-primary/10' : 'border-white/10')}>
                <p className="min-w-0 text-sm text-white">
                  {i.id === highlight && <span className="rave-label mr-2 border border-rave-primary/60 px-1.5 py-0.5 !text-[9.5px] text-rave-primary-text">{d.highlighted}</span>}
                  {d.invitationBody(i.owner_name, fmt.date(i.expires_at))}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11"
                    disabled={!!busy}
                    loading={busy === `decline-${i.id}`}
                    onClick={() => void run(`decline-${i.id}`, () => api<PremiumDuo>(`/v1/premium/duo/invites/${i.id}/decline`, { method: 'POST' }), d.declined)}
                  >
                    {d.decline}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="h-11"
                    data-autofocus={i.id === highlight || undefined}
                    disabled={!!busy}
                    loading={busy === `accept-${i.id}`}
                    onClick={async () => {
                      if (!(await ask(d.acceptTitle(i.owner_name), d.acceptBody, d.accept, false))) return;
                      await run(`accept-${i.id}`, () => api<PremiumDuo>(`/v1/premium/duo/invites/${i.id}/accept`, { method: 'POST' }), d.accepted, true);
                    }}
                  >
                    {d.accept}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {highlight && !highlighted && duo.role !== 'MEMBER' && (
        <p role="status" className="border-l-2 border-white/25 bg-white/[0.04] px-3 py-2 text-sm text-rave-muted">
          {d.notFound}
        </p>
      )}

      {/* Anggota Duo */}
      {duo.role === 'MEMBER' && duo.owner && (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-white/10 px-4 py-3">
          <div className="min-w-0">
            <p className="font-bold text-white">{d.memberOf(duo.owner.display_name)}</p>
            <p className="text-sm text-rave-muted">{d.memberBody(fmt.date(memberUntil))}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-11"
            loading={busy === 'leave'}
            disabled={!!busy}
            onClick={async () => {
              if (!(await ask(d.leaveTitle, d.leaveBody, d.leave))) return;
              await run('leave', () => api<PremiumDuo>('/v1/premium/duo/leave', { method: 'POST' }), d.left, true);
            }}
          >
            {d.leave}
          </Button>
        </div>
      )}

      {/* Pemilik Duo */}
      {duo.role === 'OWNER' && (
        <>
          <p className="text-sm text-rave-muted">{d.intro}</p>
          {duo.member ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border border-white/10 px-4 py-3">
              <div className="min-w-0">
                <p className="text-xs font-bold tracking-wide text-rave-muted uppercase">{d.memberTitle}</p>
                <p className="truncate font-bold text-white">{duo.member.display_name}</p>
                <p className="text-sm text-rave-muted">
                  {duo.member.email ? `${duo.member.email} · ` : ''}
                  {d.memberSince(fmt.date(duo.member.joined_at))}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-11"
                icon={<UserMinus className="size-4" />}
                loading={busy === 'revoke'}
                disabled={!!busy}
                onClick={async () => {
                  if (!(await ask(d.revokeTitle(duo.member!.display_name), d.revokeBody, d.revoke))) return;
                  await run('revoke', () => api<PremiumDuo>('/v1/premium/duo/member', { method: 'DELETE' }), d.revoked);
                }}
              >
                {d.revoke}
              </Button>
            </div>
          ) : (
            <>
              {duo.pending_invite && (
                <div className="flex flex-wrap items-center justify-between gap-3 border border-amber-400/40 bg-amber-400/5 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-xs font-bold tracking-wide text-amber-200 uppercase">{d.pendingTitle}</p>
                    <p className="truncate text-sm text-white">{d.pendingBody(duo.pending_invite.email, fmt.date(duo.pending_invite.expires_at))}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11"
                    loading={busy === 'cancel'}
                    disabled={!!busy}
                    onClick={() => void run('cancel', () => api<PremiumDuo>('/v1/premium/duo/invite', { method: 'DELETE' }), d.inviteCancelled)}
                  >
                    {d.cancelInvite}
                  </Button>
                </div>
              )}
              {duo.can_invite && (
                <form
                  className="grid gap-2"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void invite();
                  }}
                >
                  <label htmlFor={ids.email} className="text-xs font-bold tracking-wide text-rave-muted uppercase">
                    {d.email}
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      id={ids.email}
                      type="email"
                      inputMode="email"
                      autoComplete="off"
                      className="settings-input min-w-0 flex-1 basis-56"
                      placeholder={d.emailPlaceholder}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      onBlur={() => email && setTouched(true)}
                      aria-invalid={!!emailErr || undefined}
                      aria-describedby={emailErr ? ids.err : undefined}
                    />
                    <Button type="submit" variant="primary" className="h-11" icon={<Mail className="size-4" />} loading={busy === 'invite'} disabled={!!busy && busy !== 'invite'}>
                      {d.invite}
                    </Button>
                  </div>
                  {emailErr && (
                    <p id={ids.err} className="text-xs text-red-300">
                      {emailErr}
                    </p>
                  )}
                  <p className="text-xs text-rave-subtle">
                    {d.inviteNote} {duo.pending_invite ? d.resendHint : ''}
                  </p>
                </form>
              )}
            </>
          )}
        </>
      )}

      {!duo.role && isDuoPlan && <p className="text-sm text-rave-muted">{d.needDuo}</p>}
    </div>
  );
}
