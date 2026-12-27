import type { FastifyRequest } from 'fastify';
import { ADMIN_PERMISSIONS, adminPermissions, type AdminPermission } from '@rave/domain/settings';
import type { AuthUser } from './auth.js';
import { forbidden, unauthorized } from './errors.js';
import { settings } from './settings.js';

/**
 * Izin back office (REQ-ADM-01): matriks peran → izin diatur Super Admin (`access.role.*`) dan dibaca dari
 * pengaturan terkini, jadi perubahan berlaku seketika tanpa login ulang. Peran admin dibawa token (`admin_role`);
 * token admin lama tanpa peran diperlakukan sebagai Operasional (sama seperti IAM).
 */
export function hasPermission(u: AuthUser | null | undefined, perm: AdminPermission): boolean {
  if (!u || !u.roles.includes('admin')) return false;
  return adminPermissions(u.admin_role ?? 'OPS', (k) => settings.get(k)).includes(perm);
}

/** Baca lintas-kepemilikan di endpoint pengguna: token service, atau admin yang perannya memegang `perm` (bukan sekadar `isAdmin`). */
export function staffCan(u: AuthUser | null | undefined, perm: AdminPermission): boolean {
  return !!u?.roles.includes('service') || hasPermission(u, perm);
}

/** preHandler: admin dengan izin `perm` (atau token service antar-service). */
/** Izin back office; array = cukup salah satu (mis. melihat ATAU memutuskan antrean). */
export function requirePermission(perm: AdminPermission | AdminPermission[]) {
  const perms = Array.isArray(perm) ? perm : [perm];
  return async (req: FastifyRequest) => {
    if (!req.user) throw unauthorized();
    if (req.user.roles.includes('service')) return;
    if (!perms.some((p) => hasPermission(req.user!, p))) throw forbidden(`Peran Anda tidak memiliki akses: ${perms.map((p) => ADMIN_PERMISSIONS[p].label).join(' / ')}`);
  };
}
