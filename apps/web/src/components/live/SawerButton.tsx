import { ArrowUpRight } from 'lucide-react';
import { cx } from '@/components/ui';
import { useDict } from '@/lib/i18n';

/**
 * Tombol "Sawer" khas RAVE (gaya stiker sablon, lihat `.rave-sawer` di index.css). Membuka tautan Saweria di tab baru
 * sehingga pemutaran siaran tidak terputus. Dipasang SATU baris penuh di antara daftar chat dan kolom input
 * (LiveChat) — tidak berbagi baris dengan input agar kolom pesan tidak menyempit.
 */
export function SawerButton({ href, className }: { href: string; className?: string }) {
  const t = useDict('live').saweria;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${t.tipCta}. ${t.tipCtaHint}`} className={cx('rave-sawer', className)}>
      <span className="rave-sawer__coin" aria-hidden>
        Rp
      </span>
      <span className="min-w-0 flex-1 leading-none">
        <span className="block font-display text-[1.45rem] tracking-wide uppercase">{t.tipLabel}</span>
        <span className="mt-0.5 block truncate font-label text-[10px] font-bold tracking-[0.14em] uppercase">{t.tipSub}</span>
      </span>
      <ArrowUpRight className="size-5 flex-none" strokeWidth={2.5} aria-hidden />
    </a>
  );
}
