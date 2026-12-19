import { describe, expect, it } from 'vitest';
import { resolveTab } from '@/components/ui/Tabs';
import { DEFAULT_SETTINGS_TAB, SETTINGS_TABS, sectionFromHash, tabOfSection, TAB_SECTIONS, withSettingsTab } from './settingsTabs';

describe('peta tab Pengaturan', () => {
  it('13 bagian masing-masing ada di tepat satu tab', () => {
    const all = Object.values(TAB_SECTIONS).flat();
    expect(all).toHaveLength(13);
    expect(new Set(all).size).toBe(13);
  });
  it('zona bahaya terakhir di tab privasi', () => {
    expect(TAB_SECTIONS.privasi.at(-1)).toBe('danger');
  });
  it('anchor lama dipetakan ke tab yang benar', () => {
    expect(sectionFromHash('#set-verify')).toEqual({ id: 'verify', tab: 'profil', elementId: 'set-verify' });
    expect(sectionFromHash('#set-notifications')?.tab).toBe('notifikasi');
    expect(sectionFromHash('#subscription')?.tab).toBe('langganan');
    expect(sectionFromHash('#downloads')?.tab).toBe('pemutar');
    expect(tabOfSection('security')).toBe('privasi');
  });
  it('hash tak dikenal → null', () => {
    expect(sectionFromHash('')).toBeNull();
    expect(sectionFromHash('#set-nope')).toBeNull();
    expect(sectionFromHash('#foo')).toBeNull();
  });
  it('?tab= tak valid → default', () => {
    expect(resolveTab('xyz', SETTINGS_TABS, DEFAULT_SETTINGS_TAB)).toBe('profil');
    expect(resolveTab('pemutar', SETTINGS_TABS, DEFAULT_SETTINGS_TAB)).toBe('pemutar');
  });
});

describe('withSettingsTab', () => {
  it('mempertahankan param lain (return URL bayar ?duo= / ?student=1)', () => {
    expect(withSettingsTab('?duo=abc', 'langganan')).toBe('?duo=abc&tab=langganan');
    expect(withSettingsTab('?student=1&tab=pemutar', 'langganan')).toBe('?student=1&tab=langganan');
  });
  it('tab default menghapus ?tab= dan menyisakan param lain', () => {
    expect(withSettingsTab('?tab=privasi&duo=x', 'profil')).toBe('?duo=x');
    expect(withSettingsTab('', 'profil')).toBe('');
    expect(withSettingsTab('', 'pemutar')).toBe('?tab=pemutar');
  });
});
