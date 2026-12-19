import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { queryClient } from '@/lib/queryClient';
import { setting, usePlatformConfig } from '@/lib/platform';

/**
 * Tautan naskah. Halaman publik khusus belum ada (naskah: docs/legal/KETENTUAN-ESCROW-KONTRAK.md, draf untuk advokat);
 * sementara menaut ke halaman S&K umum. Ganti satu konstanta ini saat halaman/route khusus tersedia.
 */
export const ESCROW_TERMS_HREF = '/ketentuan#escrow';

/**
 * S&K Escrow & Layanan Kontrak Artis–Promotor (#115 D): wajib dicentang di SETIAP transaksi artis–promotor.
 * Versi aktif = pengaturan publik `legal.escrow_terms_version`; kosong = gerbang belum aktif (tidak ada kotak, tidak ada body tambahan).
 * Server tetap sumber kebenaran: versi dikirim di body `accept_escrow_terms_version`; 422 `ESCROW_TERMS_REQUIRED` bila tidak cocok.
 */
export function useEscrowTerms() {
  const cfg = usePlatformConfig();
  const version = String(setting<string>(cfg, 'legal.escrow_terms_version', '') ?? '').trim();
  // Yang dicentang = versi yang TAMPIL saat dicentang. Bila versi aktif berubah (konfigurasi dimuat ulang), centang gugur otomatis.
  const [acceptedVersion, setAccepted] = useState<string | null>(null);
  const checked = !!version && acceptedVersion === version;
  return {
    version,
    required: !!version,
    checked,
    setChecked: (v: boolean) => setAccepted(v ? version : null),
    /** Boleh melanjutkan aksi (gerbang tidak aktif, atau sudah dicentang). */
    ok: !version || checked,
    /** Sisipkan ke body permintaan: versi persis yang dicentang pengguna. */
    body: (checked ? { accept_escrow_terms_version: acceptedVersion } : {}) as { accept_escrow_terms_version?: string },
  };
}
export type EscrowTermsState = ReturnType<typeof useEscrowTerms>;

/** Versi berubah di server selagi halaman terbuka → muat ulang konfigurasi publik & minta centang ulang. */
export function handleEscrowTermsError(e: unknown, terms?: EscrowTermsState): void {
  if (e instanceof ApiError && e.problem.code === 'ESCROW_TERMS_REQUIRED') {
    terms?.setChecked(false);
    void queryClient.invalidateQueries({ queryKey: ['platform-config'] });
  }
}

export function EscrowTermsCheck({ terms, className }: { terms: Pick<EscrowTermsState, 'required' | 'checked' | 'setChecked' | 'version'>; className?: string }) {
  const d = useDict('b2b').escrowTerms;
  const id = useId();
  if (!terms.required) return null;
  return (
    <label htmlFor={id} className={`flex min-h-11 w-full cursor-pointer items-start gap-3 py-1 text-sm ${className ?? ''}`}>
      <input id={id} type="checkbox" checked={terms.checked} onChange={(e) => terms.setChecked(e.target.checked)} className="mt-0.5 size-5 shrink-0" />
      <span>
        {d.before}
        <Link to={ESCROW_TERMS_HREF} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2">
          {d.link}
        </Link>
        {d.versionNote(terms.version)}
        {d.after}
      </span>
    </label>
  );
}
