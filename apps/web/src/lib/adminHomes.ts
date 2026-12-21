import { SETTINGS, type SettingDef, type SettingGroup } from '@rave/domain/settings';
import type { IntegrationKind } from '@rave/domain/integrations';
import { RAVE_SERVICES, serviceHref } from './raveServices';

/**
 * Peta "satu pengaturan / integrasi, satu rumah" untuk Back Office Super Admin.
 * Dipakai pencarian lintas-grup di Pengaturan platform, redirect tautan lama, dan ringkasan Integrasi.
 */

/** Grup yang tetap tinggal di Platform → Pengaturan (lintas-platform, tidak punya rumah layanan/infrastruktur). */
export const PLATFORM_GROUPS: SettingGroup[] = ['general', 'branding', 'feed', 'maintenance', 'modules', 'observability'];

/** Kunci grup `storage` yang khusus backup — tinggal di Infrastruktur → Backup; sisanya di Infrastruktur → Storage. */
export const isBackupSetting = (key: string) => key === 'storage.quota_backups_gb' || key.startsWith('storage.backup_');

/** Rumah: tujuan tautan + id untuk label (nav.<id> bila `nav`, services.items.<id>.name bila `service`). */
export interface Home {
  to: string;
  kind: 'service' | 'nav';
  id: string;
}

const platformHome = (group: SettingGroup): Home => ({ to: `/admin/platform/settings?group=${group}`, kind: 'nav', id: 'settings' });

export function settingHome(def: Pick<SettingDef, 'key' | 'group'>): Home {
  const g = def.group;
  if (g === 'storage') return isBackupSetting(def.key) ? { to: '/admin/platform/backups?tab=settings', kind: 'nav', id: 'backups' } : { to: '/admin/platform/storage?tab=settings', kind: 'nav', id: 'storage' };
  const svc = RAVE_SERVICES.find((s) => s.groups.includes(g) && (!s.keys || s.keys(def.key)));
  if (svc) return { to: `${serviceHref(svc)}?tab=settings&group=${g}`, kind: 'service', id: svc.id };
  if (g === 'content') return { to: '/admin/platform/landing', kind: 'nav', id: 'landing' };
  if (g === 'access') return { to: '/admin/platform/roles', kind: 'nav', id: 'roles' };
  return platformHome(g);
}

/** Rumah tiap jenis integrasi. */
export function integrationHome(kind: IntegrationKind): Home {
  if (kind === 'storage') return { to: '/admin/platform/storage?tab=bucket', kind: 'nav', id: 'storage' };
  const svc = RAVE_SERVICES.find((s) => s.integrations?.includes(kind));
  if (!svc) return { to: '/admin/platform/integrations', kind: 'nav', id: 'integrations' };
  return { to: `${serviceHref(svc)}?tab=integrations${svc.integrations!.length > 1 ? `&kind=${kind}` : ''}`, kind: 'service', id: svc.id };
}

/** Cari pengaturan lintas-grup: cocok di label, kunci, atau deskripsi (tanpa membedakan huruf besar/kecil). */
export function findSettings(query: string, limit = 30): SettingDef[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const words = q.split(/\s+/);
  return SETTINGS.filter((s) => {
    const hay = `${s.label} ${s.key} ${s.description}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }).slice(0, limit);
}
