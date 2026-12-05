// Integrasi saweran Saweria (#51). Dana mengalir langsung di Saweria — modul ini hanya: menyimpan tautan + kunci verifikasi
// (terenkripsi), menerima webhook, dan menaruh alert TIP_ALERT di chat siaran aktif. Tidak menyentuh finance.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sanitizeDonationText, tipAlertSeconds, verifySaweriaSignature } from '@rave/domain/saweria';
import {
  assertOrg,
  audit,
  badRequest,
  config,
  conflict,
  decryptField,
  encryptField,
  forbidden,
  HttpError,
  maskField,
  notFound,
  publicWebUrl,
  requireAuth,
  settings,
  unauthorized,
  uuidv7,
  z,
  type Db,
  type ServiceContext,
} from '@rave/service-kit';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Tautan sawer hanya ke saweria.co (https) — mencegah tombol "Sawer" dipakai untuk tautan sembarang. */
export function validDonationUrl(u: string): boolean {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && (x.hostname === 'saweria.co' || x.hostname === 'www.saweria.co') && x.pathname.length > 1;
  } catch {
    return false;
  }
}

// Token overlay OBS terikat siaran: HMAC(id). Dibawa di query (browser source OBS tidak bisa mengirim header).
const overlaySig = (streamId: string) => createHmac('sha256', config.mediaSigningSecret).update(`live-overlay:${streamId}`).digest('base64url');
export const overlayToken = overlaySig;
export function verifyOverlayToken(streamId: string, token: string | undefined): boolean {
  const a = Buffer.from(String(token ?? ''));
  const b = Buffer.from(overlaySig(streamId));
  return a.length === b.length && timingSafeEqual(a, b);
}

const ACTIVE = `('LIVE','INTERRUPTED')`;
const webhookUrl = (token: string) => `${publicWebUrl()}/v1/webhooks/saweria/${token}`;

/** Info publik untuk penonton: tombol sawer tampil hanya bila sakelar global & integrasi org aktif dan tautan valid. */
export async function publicTipInfo(db: Db, orgId: string): Promise<{ donation_url: string; alert_seconds: number } | null> {
  if (!settings.bool('live.saweria_enabled')) return null;
  const i = await db.one(`SELECT donation_url, is_enabled FROM saweria_integrations WHERE org_id=$1`, [orgId]);
  if (!i?.is_enabled || !validDonationUrl(i.donation_url)) return null;
  return { donation_url: i.donation_url, alert_seconds: settings.num('live.saweria_alert_duration_sec') };
}

export const tipOut = (m: any) => ({
  id: m.id,
  donor_name: m.display_name,
  message: m.body,
  amount_idr: Number(m.meta?.amount_idr ?? 0),
  test: !!m.meta?.test,
  created_at: m.created_at,
});

async function insertTip(db: Db, streamId: string, o: { externalId: string; donor: string; amount: number; message: string; test?: boolean }): Promise<boolean> {
  const mask = settings.bool('live.saweria_profanity_mask');
  const name = sanitizeDonationText(o.donor.slice(0, 40), mask);
  const msg = sanitizeDonationText(o.message.slice(0, 200), mask);
  const meta = {
    provider: 'SAWERIA',
    external_id: o.externalId,
    donor_name: name.text,
    amount_idr: o.amount,
    message: msg.text,
    ...(name.censored || msg.censored ? { censored: true } : {}),
    ...(o.test ? { test: true } : {}),
  };
  const r = await db.query(
    `INSERT INTO chat_messages (stream_id, user_id, display_name, body, message_type, meta)
     VALUES ($1, NULL, $2, $3, 'TIP_ALERT', $4)
     ON CONFLICT (stream_id, (meta->>'external_id')) WHERE meta->>'external_id' IS NOT NULL DO NOTHING
     RETURNING id`,
    [streamId, name.text || 'Anonim', msg.text, JSON.stringify(meta)],
  );
  return r.length > 0;
}

const payload = z.object({
  version: z.union([z.string(), z.number()]).transform(String),
  id: z.string().min(1).max(100),
  amount_raw: z.coerce.number().int().min(0).max(1_000_000_000),
  donator_name: z.string().max(200).default(''),
  donator_email: z.string().max(320).default(''),
  message: z.string().max(2000).nullish().transform((v) => v ?? ''),
});

export async function saweriaRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // ============================== Webhook publik ==============================
  // Selalu 200 untuk kondisi "bukan salah pengirim" (tak ada siaran, di bawah ambang, fitur mati) agar Saweria tidak
  // mengulang terus. Tanda tangan salah → 401; token tak dikenal → 404.
  app.post('/v1/webhooks/saweria/:token', async (req) => {
    const { token } = req.params as { token: string };
    if (!TOKEN_RE.test(token)) throw notFound('Integrasi');
    const integ = await db.one(`SELECT org_id, is_enabled, stream_key_enc, min_amount_idr FROM saweria_integrations WHERE webhook_token=$1`, [token]);
    if (!integ) throw notFound('Integrasi');
    const p = payload.safeParse(req.body);
    if (!p.success) throw badRequest('Payload Saweria tidak valid');
    if (!integ.stream_key_enc) throw unauthorized('Stream Key Saweria belum diisi');
    let key: string;
    try {
      key = decryptField(integ.stream_key_enc);
    } catch {
      throw unauthorized('Stream Key Saweria tidak dapat dibaca');
    }
    const sigHeader = req.headers['saweria-callback-signature'];
    if (!verifySaweriaSignature(p.data, Array.isArray(sigHeader) ? sigHeader[0] : sigHeader, key)) throw unauthorized('Tanda tangan Saweria tidak valid');

    if (!settings.bool('live.saweria_enabled') || !settings.bool('modules.live') || !integ.is_enabled) return { ok: true, ignored: 'disabled' };
    if (p.data.amount_raw < Number(integ.min_amount_idr)) return { ok: true, ignored: 'below_min' };
    const s = await db.one(`SELECT id FROM streams WHERE org_id=$1 AND status IN ${ACTIVE} ORDER BY started_at DESC NULLS LAST LIMIT 1`, [integ.org_id]);
    if (!s) return { ok: true, ignored: 'no_live' };
    const created = await insertTip(db, s.id, {
      externalId: p.data.id,
      donor: p.data.donator_name || 'Anonim',
      amount: p.data.amount_raw,
      message: p.data.message,
    });
    return { ok: true, duplicate: !created };
  });

  // ============================== Overlay OBS (token) ==============================
  app.get('/v1/live/overlay/:id/alerts', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { token?: string; after?: string };
    if (!UUID_RE.test(id)) throw notFound('Siaran');
    if (!verifyOverlayToken(id, q.token)) throw forbidden('Token overlay tidak valid');
    reply.header('cache-control', 'no-store');
    const after = Number(q.after) || 0;
    const rows = await db.query(
      `SELECT id, display_name, body, meta, created_at FROM chat_messages
        WHERE stream_id=$1 AND message_type='TIP_ALERT' AND deleted_at IS NULL AND ($2::bigint = 0 OR id > $2)
        ORDER BY id DESC LIMIT 20`,
      [id, after],
    );
    // Panggilan pertama (after=0) hanya mengembalikan penanda terakhir — alert lama tidak diputar ulang saat overlay dimuat.
    const data = after ? rows.reverse().map(tipOut) : [];
    return { data, last_id: rows.length ? Math.max(...rows.map((r: any) => Number(r.id))) : after, alert_seconds: settings.num('live.saweria_alert_duration_sec') };
  });

  // ============================== Studio (anggota org) ==============================
  await app.register(async (s) => {
    s.addHook('preHandler', requireAuth);
    const orgOf = (req: any) => {
      const orgId = (req.query as any)?.org_id ?? (req.body as any)?.org_id;
      if (!orgId || !UUID_RE.test(orgId)) throw badRequest('org_id wajib');
      assertOrg(req.user, orgId, ['OWNER', 'ADMIN', 'MEMBER']);
      return orgId as string;
    };
    const view = (i: any) =>
      i
        ? {
            configured: true,
            donation_url: i.donation_url,
            is_enabled: i.is_enabled,
            min_amount_idr: Number(i.min_amount_idr),
            webhook_url: webhookUrl(i.webhook_token),
            stream_key_hint: i.stream_key_enc ? safeHint(i.stream_key_enc) : null,
          }
        : { configured: false, donation_url: '', is_enabled: false, min_amount_idr: 5000, webhook_url: null, stream_key_hint: null };
    const safeHint = (enc: string) => {
      try {
        return maskField(decryptField(enc)).slice(-8);
      } catch {
        return null;
      }
    };

    s.get('/v1/live/studio/saweria', async (req) => {
      const orgId = orgOf(req);
      const i = await db.one(`SELECT * FROM saweria_integrations WHERE org_id=$1`, [orgId]);
      return { ...view(i), global_enabled: settings.bool('live.saweria_enabled') };
    });

    s.put('/v1/live/studio/saweria', async (req) => {
      const orgId = orgOf(req);
      const b = z
        .object({
          org_id: z.string().uuid(),
          donation_url: z.string().trim().max(300),
          stream_key: z.string().trim().min(8, 'Stream Key terlalu pendek').max(200).optional(),
          is_enabled: z.boolean().optional(),
          min_amount_idr: z.number().int().min(0).max(100_000_000).optional(),
        })
        .parse(req.body);
      if (!validDonationUrl(b.donation_url)) throw badRequest('Tautan harus berupa alamat https://saweria.co/<nama-kamu>');
      const existing = await db.one(`SELECT * FROM saweria_integrations WHERE org_id=$1`, [orgId]);
      const enc = b.stream_key ? encryptField(b.stream_key) : (existing?.stream_key_enc ?? null);
      if (existing) {
        await db.query(
          `UPDATE saweria_integrations SET donation_url=$2, stream_key_enc=$3, is_enabled=$4, min_amount_idr=$5, updated_at=now() WHERE org_id=$1`,
          [orgId, b.donation_url, enc, b.is_enabled ?? existing.is_enabled, b.min_amount_idr ?? existing.min_amount_idr],
        );
      } else {
        await db.query(
          `INSERT INTO saweria_integrations (id, org_id, donation_url, webhook_token, stream_key_enc, is_enabled, min_amount_idr) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [uuidv7(), orgId, b.donation_url, randomBytes(24).toString('base64url'), enc, b.is_enabled ?? true, b.min_amount_idr ?? 5000],
        );
      }
      await audit(db, { actorId: req.user!.sub, action: 'live.saweria.update', entity: 'org', entityId: orgId, data: { key_changed: !!b.stream_key, enabled: b.is_enabled ?? null } });
      const i = await db.one(`SELECT * FROM saweria_integrations WHERE org_id=$1`, [orgId]);
      return { ...view(i), global_enabled: settings.bool('live.saweria_enabled') };
    });

    // Kirim saweran uji ke siaran aktif org (Rp25.000) — untuk mencoba tampilan alert/overlay sebelum live.
    s.post('/v1/live/studio/saweria/test', async (req) => {
      const orgId = orgOf(req);
      if (!settings.bool('live.saweria_enabled')) throw new HttpError(503, 'Service Unavailable', 'Fitur saweran sedang dimatikan');
      const i = await db.one(`SELECT org_id FROM saweria_integrations WHERE org_id=$1`, [orgId]);
      if (!i) throw conflict('Simpan pengaturan Saweria dulu');
      const st = await db.one(`SELECT id FROM streams WHERE org_id=$1 AND status IN ${ACTIVE} ORDER BY started_at DESC NULLS LAST LIMIT 1`, [orgId]);
      if (!st) throw conflict('Tidak ada siaran yang sedang tayang — mulai siaran dulu, lalu kirim tes');
      await insertTip(db, st.id, { externalId: `test-${uuidv7()}`, donor: 'Tes Saweran', amount: 25_000, message: 'Semangat manggungnya!', test: true });
      return { ok: true, stream_id: st.id };
    });

    // Ringkasan saweran siaran (tanpa tes) + tautan overlay OBS.
    s.get('/v1/live/studio/streams/:id/tips', async (req) => {
      const { id } = req.params as { id: string };
      if (!UUID_RE.test(id)) throw notFound('Siaran');
      const st = await db.one(`SELECT id, org_id FROM streams WHERE id=$1`, [id]);
      if (!st) throw notFound('Siaran');
      assertOrg(req.user, st.org_id, ['OWNER', 'ADMIN', 'MEMBER']);
      const k = await db.one(
        `SELECT count(*)::int AS n, count(DISTINCT lower(meta->>'donor_name'))::int AS donors, coalesce(sum((meta->>'amount_idr')::bigint),0)::bigint AS total
           FROM chat_messages WHERE stream_id=$1 AND message_type='TIP_ALERT' AND deleted_at IS NULL AND coalesce(meta->>'test','') <> 'true'`,
        [id],
      );
      return {
        tips: k?.n ?? 0,
        donors: k?.donors ?? 0,
        total_idr: Number(k?.total ?? 0),
        overlay_url: `${publicWebUrl()}/live/overlay/${id}?token=${overlayToken(id)}`,
      };
    });
  });
}
