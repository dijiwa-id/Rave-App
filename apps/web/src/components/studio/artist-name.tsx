import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, Info, Lock, Pencil } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import type { Me } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import { useDict } from '@/lib/i18n';
import { Button, Input, cx, toast } from '@/components/ui';
import { ARTIST_NAME_MAX, artistNameError } from './artist-profile';

/** GET /v1/studio/artists/:artistId/name */
export interface ArtistNameState {
  name: string;
  verified: boolean;
  pending_name: string | null;
  pending_name_at: string | null;
  name_review_note: string | null;
  can_rename: boolean;
  blocked_reason: null | 'kyc' | 'role';
}

type RenameResult = { status: 'APPLIED'; name: string } | { status: 'PENDING'; pending_name: string };

export const artistNameKey = (aid: string) => ['artist-name', aid] as const;

/**
 * Nama org di sidebar (OrgSwitcher) berasal dari /v1/me (bukan dari token — tak perlu merotasi refresh token).
 * Nama org disinkronkan IAM lewat event (asinkron), jadi bila belum berubah coba sekali lagi sebentar kemudian.
 */
async function refreshOrgClaims(artistId: string, name: string, retry = true) {
  try {
    const me = await api<Me>('/v1/me');
    useAuth.getState().setUser(me);
    const org = me.orgs.find((o) => o.artist_id === artistId);
    if (retry && org && org.name !== name) setTimeout(() => void refreshOrgClaims(artistId, name, false), 3000);
  } catch {
    /* nama di sidebar akan diperbarui pada muat ulang berikutnya */
  }
}

/**
 * Kontrol ubah nama artis — sengaja terpisah dari draf profil (tidak ikut tombol simpan profil).
 * Artis belum terverifikasi: langsung diterapkan. Artis terverifikasi: menjadi pengajuan yang ditinjau admin.
 * Diletakkan di dalam <form> profil, jadi semua tombol `type="button"` dan Enter ditangani manual.
 */
export function ArtistNameControl({ artistId, slug, fallbackName }: { artistId: string; slug?: string; fallbackName: string }) {
  const t = useDict('b2b').studio.profile;
  const qc = useQueryClient();
  const inputId = useId();
  const hintId = useId();
  const errId = useId();
  const q = useQuery({ queryKey: artistNameKey(artistId), queryFn: () => api<ArtistNameState>(`/v1/studio/artists/${artistId}/name`), staleTime: 30_000 });
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);

  const s = q.data;
  const name = s?.name ?? fallbackName;
  const err = editing ? artistNameError(value, name) : null;
  const errText = err === 'short' ? t.renameErrShort : err === 'long' ? t.renameErrLong(ARTIST_NAME_MAX) : err === 'same' ? t.renameErrSame : null;

  function open() {
    setValue(s?.pending_name ?? name);
    setTouched(false);
    setEditing(true);
  }

  async function submit() {
    setTouched(true);
    if (busy || err) return;
    setBusy(true);
    try {
      const r = await api<RenameResult>(`/v1/studio/artists/${artistId}/name`, { method: 'PUT', body: { name: value.trim() } });
      setEditing(false);
      if (r.status === 'APPLIED') {
        toast.success(t.renameApplied);
        await Promise.all([qc.invalidateQueries({ queryKey: ['artist', artistId] }), slug ? qc.invalidateQueries({ queryKey: ['artist', slug] }) : null, refreshOrgClaims(artistId, r.name)]);
      } else {
        toast.success(t.renameSubmitted);
      }
      await qc.invalidateQueries({ queryKey: artistNameKey(artistId) });
    } catch (e) {
      // 403/400/422: pesan `detail` dari server ditampilkan apa adanya.
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    setBusy(true);
    try {
      await api(`/v1/studio/artists/${artistId}/name`, { method: 'DELETE' });
      toast.success(t.renameWithdrawn);
      await qc.invalidateQueries({ queryKey: artistNameKey(artistId) });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }

  const locked = !s || !s.can_rename;

  return (
    <div className="sm:col-span-2" role="group" aria-labelledby={`${inputId}-label`}>
      <p id={`${inputId}-label`} className="mb-1.5 block text-sm font-bold text-b2b-ink">
        {t.displayName}
      </p>

      {editing ? (
        <div className="space-y-2">
          <label htmlFor={inputId} className="sr-only">
            {t.renameLabel}
          </label>
          <Input
            id={inputId}
            value={value}
            autoFocus
            maxLength={ARTIST_NAME_MAX + 20}
            aria-invalid={touched && !!errText}
            aria-describedby={cx(hintId, touched && errText && errId)}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => setTouched(true)}
            onKeyDown={(e) => {
              // Cegah Enter mengirim form profil di sekelilingnya.
              if (e.key === 'Enter') {
                e.preventDefault();
                void submit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
          {touched && errText && (
            <p id={errId} className="text-xs font-semibold text-red-600">
              {errText}
            </p>
          )}
          <div id={hintId} className="space-y-1 text-xs text-b2b-muted">
            {s?.verified && (
              <p className="flex gap-1 font-semibold text-amber-700">
                <Info className="mt-0.5 size-3 shrink-0" aria-hidden /> {t.renameReviewNotice}
              </p>
            )}
            {s?.pending_name && <p>{t.renameReplaceHint}</p>}
            <p>{t.renameSlugHint(slug ?? '')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="ink" loading={busy} disabled={!!err} onClick={() => void submit()}>
              {s?.verified ? t.renameSubmit : t.renameSave}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              {t.renameCancel}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 basis-56">
            <Input value={name} readOnly aria-readonly aria-label={t.displayName} className={cx('text-b2b-muted', locked && 'pr-9')} />
            {locked && <Lock className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-b2b-muted" aria-hidden />}
          </div>
          {s?.can_rename && (
            <Button type="button" size="md" variant="outline-ink" icon={<Pencil className="size-4" />} onClick={open}>
              {t.rename}
            </Button>
          )}
        </div>
      )}

      {/* Status & penjelasan */}
      <div className="mt-2 space-y-2 text-xs text-b2b-muted" aria-live="polite">
        {q.isLoading && <p className="h-4 w-48 animate-pulse bg-b2b-line/60" aria-hidden />}
        {q.error && !s && (
          <p className="flex flex-wrap gap-1 text-red-600">
            {t.renameLoadError}
            <button type="button" className="font-bold underline" onClick={() => void q.refetch()}>
              {t.renameRetry}
            </button>
          </p>
        )}
        {s?.pending_name && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-800">
            <span className="flex min-w-0 items-center gap-1 font-semibold">
              <Clock className="size-3.5 shrink-0" aria-hidden />
              <span className="break-words">{t.renamePending(s.pending_name)}</span>
            </span>
            {s.pending_name_at && <span>{t.renamePendingSince(fmt.dateTime(s.pending_name_at))}</span>}
            {/* DELETE cukup keanggotaan ber-peran tulis (tanpa KYC) — jadi juga tersedia saat diblokir karena KYC. */}
            {(s.can_rename || s.blocked_reason === 'kyc') && !editing && (
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void withdraw()} className="ml-auto">
                {t.renameWithdraw}
              </Button>
            )}
          </div>
        )}
        {s?.name_review_note && !s.pending_name && (
          <p className="border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-700">{t.renameRejected(s.name_review_note)}</p>
        )}
        {s && !s.can_rename && s.blocked_reason === 'kyc' && (
          <p className="flex flex-wrap items-center gap-1">
            <Info className="size-3 shrink-0" aria-hidden /> {t.renameLockedKyc}{' '}
            <Link to="/app/settings?tab=profil#set-verify" className="font-bold text-b2b-ink underline">
              {t.renameLockedKycCta}
            </Link>
          </p>
        )}
        {s && !s.can_rename && s.blocked_reason === 'role' && (
          <p className="flex gap-1">
            <Info className="mt-0.5 size-3 shrink-0" aria-hidden /> {t.renameLockedRole}
          </p>
        )}
        {!editing && s?.can_rename && (
          <p className="flex gap-1">
            <Info className="mt-0.5 size-3 shrink-0" aria-hidden /> {s.verified ? t.renameVerifiedHint : t.renameDirectHint} {t.renameSlugHint(slug ?? '')}
          </p>
        )}
      </div>
    </div>
  );
}
