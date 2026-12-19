import { createHash } from 'node:crypto';
import type { Db } from '@rave/service-kit';

/**
 * Batas laju uji WhatsApp dari dasbor, disimpan di DB (`wa_test_sends`) agar berlaku lintas restart/instance.
 * Pesan uji = biaya + risiko spam ke nomor orang lain → berlapis: per admin, per nomor tujuan, dan global per jam.
 */
export const WA_LIMITS = {
  sendPerActor: { n: 5, minutes: 10 },
  sendPerDest: { n: 2, minutes: 60 },
  sendGlobal: { n: 20, minutes: 60 },
  connPerActor: { n: 10, minutes: 10 },
} as const;

export const destHash = (e164: string) => createHash('sha256').update(`watest:${e164}`).digest('hex');

export type WaClaim = { ok: true } | { ok: false; scope: 'actor' | 'dest' | 'global' };

/** Catat satu percobaan bila masih dalam batas (atomik: kunci advisory di dalam transaksi). */
export async function claimWaTest(db: Db, o: { kind: 'send' | 'conn'; actor: string; dest?: string }): Promise<WaClaim> {
  return db.tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('wa_test_sends'))`);
    const count = async (where: string, params: unknown[], minutes: number) =>
      Number((await c.query(`SELECT count(*)::int AS n FROM wa_test_sends WHERE ${where} AND at > now() - make_interval(mins => $${params.length + 1})`, [...params, minutes])).rows[0].n);
    if (o.kind === 'conn') {
      if ((await count(`kind='conn' AND actor_id=$1`, [o.actor], WA_LIMITS.connPerActor.minutes)) >= WA_LIMITS.connPerActor.n) return { ok: false, scope: 'actor' } as const;
    } else {
      const h = o.dest ? destHash(o.dest) : null;
      if ((await count(`kind='send' AND actor_id=$1`, [o.actor], WA_LIMITS.sendPerActor.minutes)) >= WA_LIMITS.sendPerActor.n) return { ok: false, scope: 'actor' } as const;
      if (h && (await count(`kind='send' AND dest_hash=$1`, [h], WA_LIMITS.sendPerDest.minutes)) >= WA_LIMITS.sendPerDest.n) return { ok: false, scope: 'dest' } as const;
      if ((await count(`kind='send'`, [], WA_LIMITS.sendGlobal.minutes)) >= WA_LIMITS.sendGlobal.n) return { ok: false, scope: 'global' } as const;
    }
    await c.query(`INSERT INTO wa_test_sends (kind, actor_id, dest_hash) VALUES ($1,$2,$3)`, [o.kind, o.actor, o.kind === 'send' && o.dest ? destHash(o.dest) : null]);
    return { ok: true } as const;
  });
}
