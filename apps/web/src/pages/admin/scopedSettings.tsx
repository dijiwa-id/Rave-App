import { useSearchParams } from 'react-router-dom';
import { SETTINGS, type SettingDef, type SettingGroup } from '@rave/domain/settings';
import { type TabDef } from '@/components/ui';
import { ChangeHistory } from '@/components/b2b/ChangeHistory';
import { SettingsEditor } from './PlatformSettings';

/**
 * Tab "Pengaturan" + "Riwayat" untuk sebuah halaman kategori (layanan, Storage, Backup): editor memakai kumpulan grup
 * (opsional dibatasi `filter`) dan riwayat dibatasi ke kunci yang sama. Satu implementasi dipakai semua halaman.
 * `setTab` = pengganti tab milik halaman induk (param `tab`), agar "riwayat" per pengaturan membuka tab Riwayat.
 */
export function scopedSettingsTabs({
  id,
  groups,
  filter,
  setTab,
  header,
}: {
  id: string;
  groups: SettingGroup[];
  filter?: (d: SettingDef) => boolean;
  setTab: (tab: 'history', extra?: Record<string, string | null>) => void;
  /** Konten di atas editor (mis. catatan "pengaturan yang sudah disiapkan"). */
  header?: React.ReactNode;
}): { settings: Omit<TabDef, 'label'>; history: Omit<TabDef, 'label'> } {
  const keys = SETTINGS.filter((s) => groups.includes(s.group) && (!filter || filter(s))).map((s) => s.key);
  return {
    settings: {
      id: 'settings',
      keepMounted: true, // draf form tidak hilang saat pindah tab
      render: () => (
        <>
          {header}
          <SettingsEditor key={id} groups={groups} filter={filter} embedded onShowHistory={(key) => setTab('history', { key })} />
        </>
      ),
    },
    history: { id: 'history', render: () => <ScopedHistory keys={keys} /> },
  };
}

function ScopedHistory({ keys }: { keys: string[] }) {
  const [params, setParams] = useSearchParams();
  const k = params.get('key') ?? '';
  return (
    <ChangeHistory
      keys={keys}
      k={k}
      setK={(key) =>
        setParams((p) => {
          const n = new URLSearchParams(p);
          if (key) n.set('key', key);
          else n.delete('key');
          return n;
        }, { replace: true })
      }
    />
  );
}
