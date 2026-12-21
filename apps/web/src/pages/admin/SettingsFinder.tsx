import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Search } from 'lucide-react';
import { SETTING_GROUPS } from '@rave/domain/settings';
import { findSettings, settingHome, type Home } from '@/lib/adminHomes';
import { useDict } from '@/lib/i18n';
import { Badge, InfoTip, Input } from '@/components/ui';

/** Nama tampilan sebuah "rumah" (layanan atau halaman nav) di bahasa aktif. */
export function useHomeLabel() {
  const d = useDict('admin');
  const cms = useDict('cms').title;
  return (h: Home) => {
    if (h.kind === 'service') return (d.services.items as Record<string, { name: string }>)[h.id]?.name ?? h.id;
    if (h.id === 'landing') return cms;
    return (d.nav as Record<string, unknown>)[h.id] as string;
  };
}

/**
 * Pencarian lintas-grup di Platform → Pengaturan: menemukan pengaturan apa pun di seluruh platform dan menautkannya ke
 * rumahnya (halaman layanan / infrastruktur), supaya tidak ada pengaturan yang "hilang" setelah dipindah per kategori.
 */
export function SettingsFinder() {
  const t = useDict('admin').settings.finder;
  const homeLabel = useHomeLabel();
  const [q, setQ] = useState('');
  const results = findSettings(q);
  return (
    <section aria-label={t.title} className="b2b-surface mb-6 border border-b2b-line p-4">
      <div className="mb-1.5 flex items-center gap-2 text-sm font-bold text-b2b-ink">
        <Search className="size-4" aria-hidden />
        <label htmlFor="settings-finder">{t.title}</label>
        <InfoTip label={t.title} descId="settings-finder-desc">
          {t.hint}
        </InfoTip>
      </div>
      <Input id="settings-finder" aria-describedby="settings-finder-desc" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t.placeholder} maxLength={80} />
      {q.trim().length >= 2 && (
        <div className="mt-3" aria-live="polite">
          {results.length === 0 ? (
            <p className="text-sm text-b2b-muted">{t.none(q.trim())}</p>
          ) : (
            <ul className="divide-y divide-b2b-line border border-b2b-line">
              {results.map((s) => {
                const home = settingHome(s);
                return (
                  <li key={s.key} className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold">{s.label}</p>
                      <p className="truncate font-mono text-xs text-b2b-muted">{s.key}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge tone="neutral">{SETTING_GROUPS[s.group].label}</Badge>
                      <Link to={home.to} className="inline-flex min-h-11 items-center text-sm font-bold underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink">
                        {t.openIn(homeLabel(home))}
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
