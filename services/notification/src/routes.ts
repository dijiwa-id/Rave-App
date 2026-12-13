import type { FastifyInstance } from 'fastify';
import { render } from './templates.js';
import { verifyUnsubscribe } from './unsubscribe.js';
import { badRequest, nextCursor, notFound, pageParams, reqLocale, requireAuth, z, type ServiceContext } from '@rave/service-kit';

const prefSchema = z.object({
  category: z.enum(['booking', 'payment', 'event', 'release', 'system', 'social']),
  push: z.boolean(),
  email: z.boolean(),
  whatsapp: z.boolean(),
  quiet_start: z.number().int().min(0).max(23).nullable().optional(),
  quiet_end: z.number().int().min(0).max(23).nullable().optional(),
});

const page = (title: string, body: string) =>
  `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>` +
  `<body style="font-family:Arial,Helvetica,sans-serif;max-width:440px;margin:15vh auto;padding:0 20px;color:#181818"><h1 style="font-size:20px">${title}</h1>${body}</body></html>`;
const CATEGORY_LABEL: Record<string, string> = { booking: 'booking', payment: 'pembayaran', event: 'event', release: 'rilis baru', system: 'sistem', social: 'sosial' };

export async function routes(root: FastifyInstance, ctx: ServiceContext) {
  // Dua konteks terenkapsulasi: hook requireAuth hanya berlaku di `authed`, bukan di tautan berhenti langganan.
  await root.register(async (app) => publicRoutes(app, ctx));
  await root.register(async (app) => authedRoutes(app, ctx));
}

async function publicRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Publik (tanpa login): tautan di footer email. GET hanya menampilkan konfirmasi — pemindai tautan email tidak boleh
  // berhenti-langganan-kan pengguna; POST (tombol, atau one-click RFC 8058) yang mematikan email kategori itu.
  // Tombol di halaman konfirmasi mengirim form urlencoded; isinya tidak dipakai (token ada di query).
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => done(null, {}));

  app.get('/v1/notifications/unsubscribe', async (req, reply) => {
    const { t } = req.query as { t?: string };
    const v = verifyUnsubscribe(t);
    reply.type('text/html; charset=utf-8');
    if (!v) return reply.code(400).send(page('Tautan tidak valid', '<p>Tautan berhenti langganan ini tidak valid. Atur notifikasi di Pengaturan akun RAVE.</p>'));
    return page(
      'Berhenti menerima email?',
      `<p>Email notifikasi kategori <b>${CATEGORY_LABEL[v.category]}</b> tidak akan dikirim lagi. Notifikasi di dalam aplikasi tetap masuk.</p>` +
        `<form method="post" action="/v1/notifications/unsubscribe?t=${encodeURIComponent(t!)}"><button style="background:#5b2a6e;color:#fff;border:0;padding:12px 18px;font-weight:700;cursor:pointer">Ya, berhenti</button></form>`,
    );
  });

  app.post('/v1/notifications/unsubscribe', async (req, reply) => {
    const { t } = req.query as { t?: string };
    const v = verifyUnsubscribe(t);
    if (!v) throw badRequest('Tautan berhenti langganan tidak valid');
    await db.query(
      `INSERT INTO preferences (user_id, category, email) VALUES ($1,$2,false)
       ON CONFLICT (user_id, category) DO UPDATE SET email=false`,
      [v.userId, v.category],
    );
    // Hentikan juga email kategori ini yang sudah mengantre.
    await db.query(
      `UPDATE deliveries SET status='SKIPPED', last_error='pengguna berhenti langganan email kategori ini'
        WHERE status='PENDING' AND channel='email' AND notification_id IN (SELECT id FROM notifications WHERE user_id=$1 AND category=$2)`,
      [v.userId, v.category],
    );
    if ((req.headers.accept ?? '').includes('text/html')) {
      reply.type('text/html; charset=utf-8');
      return page('Berhenti berlangganan berhasil', `<p>Email kategori <b>${CATEGORY_LABEL[v.category]}</b> dimatikan. Anda bisa menyalakannya lagi di Pengaturan akun RAVE.</p>`);
    }
    return { ok: true, category: v.category };
  });

}

async function authedRoutes(app: FastifyInstance, { db }: ServiceContext) {
  app.addHook('preHandler', requireAuth);

  app.get('/v1/notifications', async (req) => {
    const q = req.query as { cursor?: string; limit?: string; unread?: string };
    const { limit, offset } = pageParams(q);
    const loc = reqLocale(req);
    const raw = await db.query(
      `SELECT id, category, title, body, link, read_at, created_at, template, params FROM notifications
       WHERE user_id=$1 ${q.unread === 'true' ? 'AND read_at IS NULL' : ''}
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [req.user!.sub, limit, offset],
    );
    // #69: judul/isi dirender sesuai Accept-Language; baris lama tanpa template memakai teks tersimpan. Bentuk respons tetap.
    const rows = raw.map(({ template, params, ...n }: any) => ({ ...n, ...render(template, params, loc, { title: n.title, body: n.body }) }));
    return { data: rows, next_cursor: nextCursor(offset, limit, rows.length) };
  });

  app.get('/v1/notifications/unread-count', async (req) => {
    const r = await db.one(`SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL`, [req.user!.sub]);
    return { unread: r?.n ?? 0 };
  });

  app.post('/v1/notifications/:id/read', async (req) => {
    const { id } = req.params as { id: string };
    const r = await db.one(`UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id=$1 AND user_id=$2 RETURNING id, read_at`, [
      id,
      req.user!.sub,
    ]);
    if (!r) throw notFound('Notifikasi');
    return r;
  });

  app.post('/v1/notifications/read-all', async (req) => {
    const r = await db.query(`UPDATE notifications SET read_at = now() WHERE user_id=$1 AND read_at IS NULL RETURNING id`, [req.user!.sub]);
    return { updated: r.length };
  });

  app.get('/v1/notifications/preferences', async (req) => {
    return { data: await db.query(`SELECT * FROM preferences WHERE user_id=$1`, [req.user!.sub]) };
  });

  app.put('/v1/notifications/preferences', async (req) => {
    const p = prefSchema.parse(req.body);
    return db.one(
      `INSERT INTO preferences (user_id, category, push, email, whatsapp, quiet_start, quiet_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (user_id, category) DO UPDATE SET push=$3, email=$4, whatsapp=$5, quiet_start=$6, quiet_end=$7
       RETURNING *`,
      [req.user!.sub, p.category, p.push, p.email, p.whatsapp, p.quiet_start ?? null, p.quiet_end ?? null],
    );
  });
}
