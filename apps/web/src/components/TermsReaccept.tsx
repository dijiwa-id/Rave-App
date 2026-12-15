import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import type { Me } from '@/lib/types';
import { useAuth } from '@/stores/auth';
import { Dialog, DialogButton, toast } from '@/components/ui';

/**
 * Setuju ulang Syarat & Ketentuan saat versi aktif dinaikkan (`me.terms_reaccept_required`). Wajib diputuskan:
 * Escape/klik latar tidak menutup, pilihannya setuju atau keluar. Server tetap sumber kebenaran (POST /v1/me/terms/accept).
 */
export function TermsReaccept() {
  const d = useDict('public').login.reaccept;
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const refreshToken = useAuth((s) => s.refreshToken);
  const qc = useQueryClient();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const { pathname } = useLocation();
  const version = user?.terms_version;
  // Halaman S&K & Privasi tetap terbaca (tautan di modal membukanya di tab baru).
  const readingTerms = pathname === '/ketentuan' || pathname === '/privasi';
  const open = !!user && !!user.terms_reaccept_required && !!version && !readingTerms;
  if (!open || !version) return null;

  async function accept() {
    if (!checked || busy || !version) return;
    setBusy(true);
    try {
      await api('/v1/me/terms/accept', { body: { version } });
      setUser(await api<Me>('/v1/me'));
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    try {
      if (refreshToken) await api('/v1/auth/logout', { body: { refresh_token: refreshToken } });
    } catch {
      // keluar lokal tetap dijalankan
    }
    useAuth.getState().clear();
    qc.clear();
  }

  return (
    <Dialog
      open
      alert
      dismissible={false}
      onClose={() => {}}
      kicker={d.kicker}
      title={d.title}
      initialFocus="#terms-reaccept-check"
      footer={
        <>
          <DialogButton variant="ghost" className="!h-11" onClick={logout}>
            {d.logout}
          </DialogButton>
          <DialogButton variant="primary" className="!h-11" disabled={!checked || busy} onClick={accept}>
            {busy ? d.saving : d.accept}
          </DialogButton>
        </>
      }
    >
      <p>{d.body(version)}</p>
      <p className="mt-3">
        <Link to="/ketentuan" target="_blank" rel="noopener" className="inline-flex min-h-11 items-center font-semibold text-rave-primary-text underline decoration-2 underline-offset-4">
          {d.read}
        </Link>
      </p>
      <label htmlFor="terms-reaccept-check" className="mt-1 flex min-h-11 cursor-pointer items-start gap-3 py-1">
        <input id="terms-reaccept-check" type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="mt-0.5 size-6 shrink-0 accent-[#F4C21F]" />
        <span>{d.check}</span>
      </label>
    </Dialog>
  );
}
