import { forbidden } from './errors.js';
import type { Consumers } from './bus.js';

/**
 * Akun ditangguhkan (#16): service yang menyentuh uang/tiket/kontrak menyimpan read model `suspended_users`
 * dari event iam.user.suspended / unsuspended, sehingga aksi sensitif ditolak SEGERA — tidak menunggu token akses (≤ 15 mnt) habis.
 * Setiap service pemakai wajib punya tabel `suspended_users (user_id uuid primary key, suspended_at timestamptz)` di migrasinya.
 */
export function suspensionConsumers(): Consumers {
  return {
    'iam.user.suspended': async (e, tx) => {
      await tx.query(`INSERT INTO suspended_users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [e.payload.userId]);
    },
    'iam.user.unsuspended': async (e, tx) => {
      await tx.query(`DELETE FROM suspended_users WHERE user_id = $1`, [e.payload.userId]);
    },
  };
}

export async function assertNotSuspended(q: { query: (sql: string, params?: unknown[]) => Promise<any> }, userId: string | undefined | null) {
  if (!userId) return;
  const r = await q.query(`SELECT 1 FROM suspended_users WHERE user_id = $1`, [userId]);
  const rows = Array.isArray(r) ? r : r.rows;
  if (rows?.length) throw forbidden('Akun ini ditangguhkan. Hubungi dukungan RAVE.');
}
