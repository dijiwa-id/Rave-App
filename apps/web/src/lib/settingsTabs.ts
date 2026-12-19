/**
 * Peta tab Pengaturan (#117 T5a): tiap bagian (`set-<id>`) hidup di tepat satu tab. Fungsi murni agar
 * tautan lama `/app/settings#set-verify` / `#downloads` tetap bisa dipetakan ke tab yang benar.
 */
export const SETTINGS_TABS = ['profil', 'langganan', 'pemutar', 'notifikasi', 'privasi'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];
export const DEFAULT_SETTINGS_TAB: SettingsTab = 'profil';

export type SettingsSectionId = 'account' | 'subscription' | 'verify' | 'language' | 'audio' | 'eq' | 'library' | 'display' | 'notifications' | 'privacy' | 'security' | 'downloads' | 'danger';

/** Urutan bagian per tab (zona bahaya selalu terakhir). */
export const TAB_SECTIONS: Record<SettingsTab, SettingsSectionId[]> = {
  profil: ['account', 'verify', 'language'],
  langganan: ['subscription'],
  pemutar: ['audio', 'eq', 'library', 'display', 'downloads'],
  notifikasi: ['notifications'],
  privasi: ['privacy', 'security', 'danger'],
};

export function tabOfSection(id: SettingsSectionId): SettingsTab {
  return SETTINGS_TABS.find((t) => TAB_SECTIONS[t].includes(id)) ?? DEFAULT_SETTINGS_TAB;
}

/** `#set-verify` atau `#verify` → bagian + tab-nya; hash lain/tak dikenal → null. */
export function sectionFromHash(hash: string): { id: SettingsSectionId; tab: SettingsTab; elementId: string } | null {
  const raw = hash.replace(/^#/, '');
  const name = raw.startsWith('set-') ? raw.slice(4) : raw;
  const all = Object.values(TAB_SECTIONS).flat();
  const id = all.find((s) => s === name);
  return id ? { id, tab: tabOfSection(id), elementId: `set-${id}` } : null;
}

/** Query baru dengan `tab` diganti; param lain (mis. `?duo=`, `?student=1` dari return URL pembayaran) dipertahankan. */
export function withSettingsTab(search: string, tab: SettingsTab): string {
  const sp = new URLSearchParams(search);
  if (tab === DEFAULT_SETTINGS_TAB) sp.delete('tab');
  else sp.set('tab', tab);
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}
