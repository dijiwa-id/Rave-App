import { describe, expect, it } from 'vitest';
import { SETTING_GROUPS, SETTINGS } from '@rave/domain/settings';
import { INTEGRATION_PROVIDERS, type IntegrationKind } from '@rave/domain/integrations';
import { findSettings, integrationHome, PLATFORM_GROUPS, settingHome } from './adminHomes';
import { RAVE_SERVICES } from './raveServices';

describe('adminHomes', () => {
  it('setiap pengaturan punya tepat satu rumah, dan tidak ada yang tampil dobel di Pengaturan platform', () => {
    for (const s of SETTINGS) {
      const owners = RAVE_SERVICES.filter((x) => x.groups.includes(s.group) && (!x.keys || x.keys(s.key)));
      const home = settingHome(s);
      expect(home.to, s.key).toMatch(/^\/admin\//);
      if (owners.length) expect(PLATFORM_GROUPS, s.key).not.toContain(s.group);
      expect(owners.length, s.key).toBeLessThanOrEqual(1);
      // Tidak ada yatim: bila tak dimiliki layanan, harus grup platform atau halaman khusus (storage/backup, landing, peran).
      if (!owners.length) expect([...PLATFORM_GROUPS, 'storage', 'content', 'access'], s.key).toContain(s.group);
    }
  });
  it('kunci yang dipetakan ke sebuah rumah benar-benar dirender di sana', () => {
    // SettingsEditor tidak merender tipe landing/partners (punya Editor Landing sendiri).
    const rendered = (s: { type: string }) => s.type !== 'landing' && s.type !== 'partners';
    for (const s of SETTINGS) {
      const h = settingHome(s);
      if (h.to.startsWith('/admin/platform/landing')) expect(rendered(s), `${s.key} tak tampil di Editor Landing`).toBe(false);
      else if (h.kind === 'service') expect(rendered(s), s.key).toBe(true);
      else if (PLATFORM_GROUPS.includes(s.group)) expect(rendered(s), s.key).toBe(true);
    }
    expect(settingHome({ key: 'feed.cache_seconds', group: 'feed' }).to).toBe('/admin/platform/settings?group=feed');
    expect(PLATFORM_GROUPS).toContain('feed');
  });
  it('grup storage dipecah: backup ke Backup, sisanya ke Storage', () => {
    expect(settingHome({ key: 'storage.backup_keep', group: 'storage' }).to).toContain('/backups');
    expect(settingHome({ key: 'storage.quota_backups_gb', group: 'storage' }).to).toContain('/backups');
    expect(settingHome({ key: 'storage.disk_warn_pct', group: 'storage' }).to).toContain('/storage');
  });
  it('grup Platform → Pengaturan semuanya ada di registri', () => {
    for (const g of PLATFORM_GROUPS) expect(SETTING_GROUPS).toHaveProperty(g);
  });
  it('setiap jenis integrasi punya rumah di luar halaman Integrasi', () => {
    for (const kind of Object.keys(INTEGRATION_PROVIDERS) as IntegrationKind[]) expect(integrationHome(kind).to, kind).not.toBe('/admin/platform/integrations');
    expect(integrationHome('storage').to).toBe('/admin/platform/storage?tab=bucket');
    expect(integrationHome('payment').to).toContain('/services/finance');
    expect(integrationHome('email').to).toContain('kind=email');
  });
  it('pencarian menemukan setting dari grup mana pun', () => {
    expect(findSettings('x')).toEqual([]);
    expect(findSettings('backup').some((s) => s.key === 'storage.backup_keep')).toBe(true);
  });
});
