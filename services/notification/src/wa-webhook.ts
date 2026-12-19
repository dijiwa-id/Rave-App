import type { FastifyInstance } from 'fastify';
import {
  parseMetaStatuses,
  requireService,
  safeEqual,
  unauthorized,
  verifyMetaSignature,
  whatsappSettings,
  forbidden,
  type Job,
  type ServiceContext,
  type WaStatus,
  type WaStatusEvent,
} from '@rave/service-kit';

/**
 * Webhook masuk WhatsApp Cloud API (Meta) — URL: `<PUBLIC_WEB_URL>/v1/webhooks/whatsapp` (didaftarkan di Meta → WhatsApp → Configuration).
 *  - GET  : handshake `hub.mode=subscribe` + `hub.verify_token` → membalas `hub.challenge`.
 *  - POST : status pengiriman (sent/delivered/read/failed) dengan tanda tangan `X-Hub-Signature-256` = HMAC-SHA256(app secret, body mentah).
 * Konfigurasi (verify token, app secret) dibaca dari dasbor → env (`whatsappSettings`). Tanpa tanda tangan sah → 401 (satu pesan
 * untuk semua sebab agar tidak menjadi oracle). Isi pesan/OTP tidak pernah dibaca atau disimpan; nomor dimasking.
 */

/** Urutan status: pembaruan hanya menaikkan peringkat → event ganda/terbalik urutan tidak memundurkan status. */
const RANK: Record<WaStatus, number> = { sent: 1, failed: 2, delivered: 3, read: 4 };
const MAX_EVENTS = 500;

/** Satu baris per wamid dengan peringkat tertinggi (INSERT … ON CONFLICT tidak boleh menyentuh baris yang sama dua kali). */
export function dedupeEvents(events: WaStatusEvent[]): WaStatusEvent[] {
  const best = new Map<string, WaStatusEvent>();
  for (const e of events) {
    const cur = best.get(e.wamid);
    if (!cur || RANK[e.status] > RANK[cur.status]) best.set(e.wamid, e);
  }
  return [...best.values()];
}

export async function waWebhookRoutes(app: FastifyInstance, { db }: ServiceContext) {
  await app.register(async (s) => {
    // Body mentah (string) untuk HMAC; JSON diurai manual setelah tanda tangan lolos.
    s.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

    s.get('/v1/webhooks/whatsapp', async (req, reply) => {
      // Query berulang (?hub.mode=a&hub.mode=b) menjadi array — hanya string tunggal yang sah.
      const q = req.query as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const st = await whatsappSettings();
      const challenge = str(q['hub.challenge']);
      if (st.provider !== 'meta' || str(q['hub.mode']) !== 'subscribe' || !safeEqual(str(q['hub.verify_token']), st.get('WA_VERIFY_TOKEN')) || !challenge || !/^[\w.-]{1,200}$/.test(challenge))
        throw forbidden('Verifikasi webhook WhatsApp ditolak');
      // text/plain + nosniff: nilai yang dipantulkan tidak pernah ditafsirkan sebagai HTML.
      return reply.type('text/plain; charset=utf-8').header('x-content-type-options', 'nosniff').send(challenge);
    });

    s.post('/v1/webhooks/whatsapp', async (req) => {
      const raw = typeof req.body === 'string' ? req.body : '';
      const st = await whatsappSettings();
      if (st.provider !== 'meta' || !verifyMetaSignature(raw, req.headers['x-hub-signature-256'] as string | undefined, st.get('WA_APP_SECRET')))
        throw unauthorized('Tanda tangan webhook tidak valid');
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return { ok: true, ignored: true }; // bertanda tangan sah tetapi bukan JSON: 200 agar Meta tidak mengulang berhari-hari
      }
      const events = dedupeEvents(parseMetaStatuses(payload).slice(0, MAX_EVENTS));
      if (!events.length) return { ok: true, processed: 0 };
      await db.tx(async (c) => {
        await c.query(
          `INSERT INTO wa_message_status (wamid, status, status_rank, recipient_masked, error_code, error_title, status_at)
           SELECT * FROM unnest($1::text[], $2::text[], $3::smallint[], $4::text[], $5::int[], $6::text[], $7::timestamptz[])
           ON CONFLICT (wamid) DO UPDATE SET status = EXCLUDED.status, status_rank = EXCLUDED.status_rank, error_code = EXCLUDED.error_code,
             error_title = EXCLUDED.error_title, status_at = EXCLUDED.status_at, updated_at = now()
           WHERE EXCLUDED.status_rank > wa_message_status.status_rank`,
          [
            events.map((e) => e.wamid),
            events.map((e) => e.status),
            events.map((e) => RANK[e.status]),
            events.map((e) => e.recipient),
            events.map((e) => e.errorCode),
            events.map((e) => e.errorTitle),
            events.map((e) => e.at),
          ],
        );
        // Gagal asinkron (mis. nomor tidak punya WhatsApp) setelah provider menerima kiriman → antrean notifikasi ditandai FAILED.
        for (const e of events.filter((x) => x.status === 'failed'))
          await c.query(`UPDATE deliveries SET status = 'FAILED', last_error = $2 WHERE provider = 'meta' AND provider_ref = $1 AND status = 'SENT'`, [
            e.wamid,
            `whatsapp gagal${e.errorCode ? ` (kode ${e.errorCode})` : ''}${e.errorTitle ? `: ${e.errorTitle}` : ''}`.slice(0, 500),
          ]);
      });
      return { ok: true, processed: events.length };
    });
  });

  // Ringkasan 24 jam untuk dasbor Integrasi (platform memanggil dengan token service).
  app.get('/internal/whatsapp/stats', { preHandler: requireService }, async () => {
    const rows = await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM wa_message_status WHERE updated_at > now() - interval '24 hours' GROUP BY status`);
    const last = await db.one<{ at: string }>(`SELECT max(updated_at) AS at FROM wa_message_status`);
    return { last_24h: Object.fromEntries(rows.map((r) => [r.status, r.n])), last_event_at: last?.at ?? null };
  });
}

/** Retensi: status pengiriman hanya berguna untuk diagnosa jangka pendek. */
export const waStatusRetentionJob: Job = {
  name: 'wa-status-retention',
  everyMs: 6 * 3600_000,
  async run({ db }) {
    await db.query(`DELETE FROM wa_message_status WHERE wamid IN (SELECT wamid FROM wa_message_status WHERE updated_at < now() - interval '30 days' LIMIT 5000)`);
  },
};
