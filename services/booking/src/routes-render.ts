// Render PDF antar-service: booking satu-satunya service yang membawa Chromium (image + RAM VPS 2 GB), jadi dokumen
// service lain (invoice Premium/RAVE Pro dari finance) dirender lewat pool yang sama — semaphore, recycle, idle-close.
// HTML berasal dari templat service pemanggil (teks pengguna sudah di-escape di sana); di sini JS mati & jaringan diblokir.
import type { FastifyInstance } from 'fastify';
import { forbidden, HttpError, requireService, z } from '@rave/service-kit';
import { renderDocumentPdf } from './contract-pdf.js';

/** Service yang boleh memakai renderer. Tambah di sini bila service lain butuh PDF. */
const RENDER_CALLERS = new Set(['svc:finance']);
const MAX_HTML = 400_000;
const MAX_HF = 8_000;
const MAX_PDF = 8 * 1024 * 1024;
/** Harus < RENDER_TIMEOUT_MS finance (45 dtk) agar klien menerima galat generik, bukan membatalkan sendiri. */
const RENDER_TOTAL_MS = 40_000;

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
    // Batas waktu total (antrean slot + muat + cetak) di bawah batas klien finance (45 dtk). Galat Chromium/antrean TIDAK dikirim
    // ke pemanggil (bisa memuat path/versi); hanya dicatat di log dengan konteks pemanggil.
    let timer: NodeJS.Timeout | undefined;
    const ctl = new AbortController();
    let out: { pdf: Buffer; blocked: string[] };
    try {
      out = await Promise.race([
        renderDocumentPdf(b.html, {
          headerTemplate: b.header_template,
          footerTemplate: b.footer_template,
          margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
          fixedDate: b.fixed_date,
          signal: ctl.signal,
        }),
        new Promise<never>((_, rej) => (timer = setTimeout(() => {
            ctl.abort(); // tutup page Chromium → slot render dilepas, bukan menggantung di latar belakang
            rej(new Error('render timeout'));
          }, RENDER_TOTAL_MS))),
      ]);
    } catch (e) {
      req.log.error({ err: (e as Error).message, caller: req.user!.sub }, 'render PDF gagal');
      throw new HttpError(503, 'Service Unavailable', 'Pembuat PDF sedang tidak tersedia');
    } finally {
      clearTimeout(timer);
    }
    const { pdf, blocked } = out;
    if (pdf.length > MAX_PDF) {
      req.log.error({ bytes: pdf.length, caller: req.user!.sub }, 'render PDF melebihi batas ukuran');
      throw new HttpError(503, 'Service Unavailable', 'Pembuat PDF sedang tidak tersedia');
    }
    if (blocked.length) req.log.warn({ blocked: blocked.length, caller: req.user!.sub }, 'render PDF: permintaan jaringan diblokir');
    return reply.header('content-type', 'application/pdf').header('cache-control', 'no-store').send(pdf);
  });
}
