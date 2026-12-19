import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { useDict } from '@/lib/i18n';
import { useAuth } from '@/stores/auth';

const SEEN_KEY = 'rave.terms_notice_seen';
const seen = () => {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
};

/**
 * Pemberitahuan (BUKAN persetujuan wajib) saat versi S&K aktif naik (`me.terms_reaccept_required`). Banner sekali per
 * versi yang bisa ditutup; status "sudah dibaca" disimpan di localStorage per versi — sengaja tidak memanggil
 * POST /v1/me/terms/accept agar `consent_events` tidak mencatat "persetujuan" yang tidak pernah diberikan pengguna.
 */
export function TermsReaccept() {
  const d = useDict('public').login.reaccept;
  const user = useAuth((s) => s.user);
  const { pathname } = useLocation();
  const [dismissed, setDismissed] = useState<string | null>(seen);
  const version = user?.terms_version;
  const reading = pathname === '/ketentuan' || pathname === '/privasi';
  if (!user || !user.terms_reaccept_required || !version || dismissed === version || reading) return null;

  return (
    <div role="status" className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-xl items-start gap-3 border-2 border-b2b-ink bg-b2b-card p-3 text-sm text-b2b-ink shadow-[4px_4px_0_#F4C21F]">
      <p className="flex-1">
        {d.notice(version)}{' '}
        <Link to="/ketentuan" className="font-semibold underline decoration-2 underline-offset-2">
          {d.read}
        </Link>
      </p>
      <button
        type="button"
        aria-label={d.dismiss}
        onClick={() => {
          try {
            localStorage.setItem(SEEN_KEY, version);
          } catch {
            /* penyimpanan diblokir — cukup tutup untuk sesi ini */
          }
          setDismissed(version);
        }}
        className="grid size-11 shrink-0 place-items-center"
      >
        <X className="size-5" />
      </button>
    </div>
  );
}
