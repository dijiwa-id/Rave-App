import { Skeleton } from '@/components/ui';
import { useDict } from '@/lib/i18n';

/**
 * Kerangka dasbor B2B (header, 4 kartu statistik, dua kartu daftar) dengan dimensi sama dengan konten asli
 * agar peralihan ke data tidak menggeser tata letak. Dipakai Studio; bisa dipakai dasbor promotor.
 */
export function DashboardSkeleton({ stats = 4, cards = 2 }: { stats?: number; cards?: number }) {
  const c = useDict('common');
  // b2b-ink berbalik per tema → kerangka terlihat di tema terang maupun gelap.
  const bar = 'bg-b2b-ink/10';
  return (
    <div role="status" aria-busy="true" aria-label={c.ui.loading}>
      <div className="mb-6 sm:mb-8">
        <Skeleton className={`mb-3 h-1.5 w-14 ${bar}`} />
        <Skeleton className={`h-[1.85rem] w-3/4 max-w-md sm:h-10 ${bar}`} />
        <Skeleton className={`mt-2 h-5 w-full max-w-sm ${bar}`} />
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {Array.from({ length: stats }, (_, i) => (
          <Skeleton key={i} className={`h-[8.5rem] border border-b2b-line ${bar}`} />
        ))}
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        {Array.from({ length: cards }, (_, i) => (
          <Skeleton key={i} className={`h-[22rem] border border-b2b-line ${bar}`} />
        ))}
      </div>
    </div>
  );
}
