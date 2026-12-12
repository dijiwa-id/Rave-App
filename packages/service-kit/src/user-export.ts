import type { FastifyInstance } from 'fastify';
import type { Db } from './db.js';
import { requireService } from './auth.js';
import { z } from 'zod';

/** Batas baris per bagian ekspor — menjaga satu permintaan tetap kecil; kelebihannya ditandai `truncated`. */
export const EXPORT_ROW_LIMIT = 20000;

export interface ExportSection {
  /** SQL baca-saja; `$1` = id pengguna. Pilih kolom eksplisit bila tabel memuat rahasia (kunci, hash). */
  sql: string;
}

/**
 * Ekspor data pribadi (UU PDP — hak akses/portabilitas): daftarkan `GET /internal/users/:id/export` yang hanya
 * boleh dipanggil antar-service. IAM menghimpun jawaban semua service di `/v1/me/export`.
 */
export function registerUserExport(app: FastifyInstance, db: Db, sections: Record<string, ExportSection>) {
  app.get('/internal/users/:id/export', { preHandler: requireService }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const out: Record<string, { rows: unknown[]; truncated: boolean }> = {};
    for (const [name, s] of Object.entries(sections)) {
      const rows = await db.query(`${s.sql} LIMIT ${EXPORT_ROW_LIMIT + 1}`, [id]);
      out[name] = { rows: rows.slice(0, EXPORT_ROW_LIMIT), truncated: rows.length > EXPORT_ROW_LIMIT };
    }
    return { sections: out };
  });
}
