import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, callService, HttpError, requireAuth, z, type Client, type Db } from '@rave/service-kit';
import { POLICY_VERSION } from './core.js';

export const CONSENT_PURPOSES = ['marketing', 'personalization', 'ads', 'aggregate_sharing'] as const;
const ip = (req: FastifyRequest) => (req.headers['x-forwarded-for'] as string) ?? req.ip;

/** Jeda minimum antar ekspor per akun — ekspor menghimpun data dari 6 service. */
export const EXPORT_COOLDOWN_MINUTES = 5;

/**
 * Ubah persetujuan + catat peristiwanya (append-only). Tanpa perubahan nyata (nilai & versi kebijakan sama) tidak
 * ada peristiwa baru, supaya riwayat hanya berisi keputusan pengguna. Mengembalikan true bila tercatat.
 */
export async function setConsent(tx: Client, userId: string, purpose: string, granted: boolean, channel = 'app'): Promise<boolean> {
  const prev = (await tx.query(`SELECT granted, policy_version FROM consents WHERE user_id = $1 AND purpose = $2 FOR UPDATE`, [userId, purpose])).rows[0];
  if (prev && prev.granted === granted && prev.policy_version === POLICY_VERSION) return false;
  await tx.query(
    `INSERT INTO consents (user_id, purpose, policy_version, granted) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, purpose) DO UPDATE SET granted = $4, policy_version = $3, updated_at = now()`,
    [userId, purpose, POLICY_VERSION, granted],
  );
  await tx.query(`INSERT INTO consent_events (user_id, purpose, policy_version, granted, channel) VALUES ($1,$2,$3,$4,$5)`, [userId, purpose, POLICY_VERSION, granted, channel]);
  return true;
}

const EXPORT_SERVICES = ['library', 'playback', 'notification', 'finance', 'ticketing'] as const;

async function ownSections(db: Db, id: string) {
  const q = async (sql: string) => ({ rows: await db.query(sql, [id]), truncated: false });
  return {
    profile: await q(
      `SELECT id, email, phone, display_name, avatar_url, city, genres, locale, theme, full_name, birth_date, gender, bio, socials,
              id_number_masked, verified_at, premium, mfa_enabled, created_at, last_login_at FROM users WHERE id = $1`,
    ),
    login_identities: await q(`SELECT provider, subject, created_at FROM identities WHERE user_id = $1 ORDER BY created_at`),
    organization_memberships: await q(`SELECT m.org_id, o.name AS org_name, m.role, m.created_at FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1`),
    devices: await q(`SELECT id, platform, name, app_version, created_at, last_seen_at, revoked_at FROM user_devices WHERE user_id = $1 ORDER BY created_at`),
    kyc_submissions: await q(`SELECT id, org_id, level, full_name, id_number_masked, business_name, nib, status, reason, created_at, decided_at FROM kyc_submissions WHERE user_id = $1 ORDER BY created_at`),
    verification_requests: await q(`SELECT id, status, reason, created_at, decided_at FROM verification_requests WHERE user_id = $1 ORDER BY created_at`),
    consents: await q(`SELECT purpose, policy_version, granted, updated_at FROM consents WHERE user_id = $1 ORDER BY purpose`),
    consent_history: await q(`SELECT purpose, policy_version, granted, channel, created_at FROM consent_events WHERE user_id = $1 ORDER BY created_at, id`),
    account_activity: await q(`SELECT action, entity, entity_id, ip, created_at FROM audit_logs WHERE actor_id = $1 ORDER BY created_at DESC LIMIT 1000`),
  };
}

/** Riwayat consent & ekspor data pribadi (UU PDP: hak atas informasi, akses, dan portabilitas data). */
export async function privacyRoutes(app: FastifyInstance, { db, name }: { db: Db; name: string }) {
  app.register(async (s) => {
    s.addHook('preHandler', requireAuth);

    s.get('/v1/me/consents/history', async (req) => {
      const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
      return {
        data: await db.query(
          `SELECT id, purpose, policy_version, granted, channel, created_at FROM consent_events WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
          [req.user!.sub, limit],
        ),
      };
    });

    s.get('/v1/me/export', async (req, reply) => {
      const id = req.user!.sub;
      const recent = await db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_logs WHERE actor_id = $1 AND action = 'user.export' AND created_at > now() - make_interval(mins => $2)`,
        [id, EXPORT_COOLDOWN_MINUTES],
      );
      if (recent && recent.n > 0) throw new HttpError(429, 'Too Many Requests', `Ekspor data dibatasi: coba lagi dalam ${EXPORT_COOLDOWN_MINUTES} menit`);
      await audit(db, { actorId: id, action: 'user.export', entity: 'user', entityId: id, ip: ip(req) });

      const sections: Record<string, unknown> = { ...(await ownSections(db, id)) };
      const unavailable: string[] = [];
      await Promise.all(
        EXPORT_SERVICES.map(async (svc) => {
          try {
            const r = await callService<{ sections: Record<string, unknown> }>(name, svc, `/internal/users/${id}/export`);
            for (const [k, v] of Object.entries(r.sections)) sections[`${svc}.${k}`] = v;
          } catch {
            unavailable.push(svc);
          }
        }),
      );
      reply.header('content-disposition', `attachment; filename="rave-data-${id}.json"`);
      return { exported_at: new Date().toISOString(), policy_version: POLICY_VERSION, user_id: id, unavailable_services: unavailable.sort(), sections };
    });
  });
}
