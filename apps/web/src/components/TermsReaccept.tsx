import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { useDict } from '@/lib/i18n';
import { useAuth } from '@/stores/auth';
import { useTermsNotice } from '@/stores/termsNotice';
import { shouldShowTermsNotice } from '@/lib/termsNotice';
import { cx } from '@/components/ui/cx';

/**
 * Pemberitahuan (BUKAN persetujuan wajib) saat versi S&K aktif naik (`me.terms_reaccept_required`). Banner sekali per
 * versi yang bisa ditutup; status "sudah dibaca" disimpan di localStorage per versi — sengaja tidak memanggil
 * POST /v1/me/terms/accept agar `consent_events` tidak mencatat "persetujuan" yang tidak pernah diberikan pengguna.
 */
export function TermsReaccept({ placement = 'overlay', className }: { placement?: 'overlay' | 'inline'; className?: string }) {
  const d = useDict('public').login.reaccept;
  const user = useAuth((s) => s.user);
  const { pathname } = useLocation();
  const dismissed = useTermsNotice((s) => s.dismissed);
  const dismiss = useTermsNotice((s) => s.dismiss);
  const inlineHost = useTermsNotice((s) => s.inlineHost);
  const version = user?.terms_version;
  if (!user || !version || !shouldShowTermsNotice({ required: user.terms_reaccept_required, version, dismissed, pathname, placement, inlineHost })) return null;

  return (
    <div
      role="status"
      className={cx(
        placement === 'overlay'
          ? 'fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl border-2 border-b2b-ink bg-b2b-card text-b2b-ink shadow-[4px_4px_0_#F4C21F]'
          : 'shrink-0 border-t-2 border-rave-primary bg-[#1e1c1f] text-rave-paper',
        'flex items-start gap-3 p-3 text-sm',
        className,
      )}
    >
      <p className="flex-1 self-center">
        {d.notice(version)}{' '}
        <Link to="/ketentuan" className="font-semibold underline decoration-2 underline-offset-2">
          {d.read}
        </Link>
      </p>
      <button type="button" aria-label={d.dismiss} onClick={() => dismiss(version)} className="-my-1 grid size-11 shrink-0 place-items-center">
        <X className="size-5" />
      </button>
    </div>
  );
}

/** Dipasang di shell: menandai ada host inline selama shell tampil. */
export function useTermsInlineHost() {
  const set = useTermsNotice((s) => s.setInlineHost);
  useEffect(() => {
    set(true);
    return () => set(false);
  }, [set]);
}
