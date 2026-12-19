// Render PDF antar-service: booking satu-satunya service yang membawa Chromium (image + RAM VPS 2 GB), jadi dokumen
// service lain (invoice Premium/RAVE Pro dari finance) dirender lewat pool yang sama — semaphore, recycle, idle-close.
// HTML berasal dari templat service pemanggil (teks pengguna sudah di-escape di sana); di sini JS mati & jaringan diblokir.
import type { FastifyInstance } from 'fastify';
import { forbidden, requireService, z } from '@rave/service-kit';
import { renderDocumentPdf } from './contract-pdf.js';

/** Service yang boleh memakai renderer. Tambah di sini bila service lain butuh PDF. */
const RENDER_CALLERS = new Set(['svc:finance']);
const MAX_HTML = 400_000;
const MAX_HF = 8_000;

const bodySchema = z.object({
  html: z.string().min(1).max(MAX_HTML),
  header_template: z.string().max(MAX_HF).optional(),
  footer_template: z.string().max(MAX_HF).optional(),
  fixed_date: z.string().datetime().optional(),
});

export async function renderRoutes(app: FastifyInstance) {
  app.post('/internal/pdf/render', { preHandler: requireService }, async (req, reply) => {
    if (!RENDER_CALLERS.has(req.user!.sub)) throw forbidden('Service ini tidak diizinkan memakai renderer PDF');
    const b = bodySchema.parse(req.body);
    const { pdf, blocked } = await renderDocumentPdf(b.html, {
      headerTemplate: b.header_template,
      footerTemplate: b.footer_template,
      margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
      fixedDate: b.fixed_date,
    });
    if (blocked.length) req.log.warn({ blocked: blocked.length, caller: req.user!.sub }, 'render PDF: permintaan jaringan diblokir');
    return reply.header('content-type', 'application/pdf').header('cache-control', 'no-store').send(pdf);
  });
}
