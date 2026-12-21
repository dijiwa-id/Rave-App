import type { FastifyInstance } from 'fastify';
import { badRequest, requireService, z, type Db, type ServiceContext } from '@rave/service-kit';

export interface PublicProfile {
  id: string;
  name: string;
  avatar_url: string | null;
}

/**
 * Profil tampil-publik minimal untuk jejak aktivitas (feed): HANYA nama tampilan & avatar. Akun dibekukan atau
 * dihapus/dianonimkan (UU PDP, `deleted_at`) tidak dikembalikan — pemanggil harus menyembunyikan kontennya.
 * Tidak ada email/telepon/username/bio/kota di sini, sengaja.
 */
export async function publicProfiles(db: Pick<Db, 'query'>, ids: string[]): Promise<PublicProfile[]> {
  if (!ids.length) return [];
  return db.query<PublicProfile>(
    `SELECT id, display_name AS name, avatar_url FROM users WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND suspended_at IS NULL`,
    [ids],
  );
}

export function publicProfileRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Internal (library → feed playlist): batch ≤ 200 id.
  app.post('/internal/users/public-profiles', { preHandler: requireService }, async (req) => {
    const p = z.object({ ids: z.array(z.string().uuid()).max(200) }).safeParse(req.body);
    if (!p.success) throw badRequest('ids harus berupa daftar UUID (maks 200)');
    return { data: await publicProfiles(db, [...new Set(p.data.ids)]) };
  });
}
