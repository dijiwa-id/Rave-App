// Penyimpanan permanen invoice PDF (#116 tahap 2). PDF dirender SEKALI untuk invoice lunas lalu disimpan; unduhan pengguna,
// unduhan admin, dan lampiran email semuanya memakai byte tersimpan yang sama (sha256 diverifikasi saat dibaca).
// Backend: bucket S3 (`createObjectStore`, ADR-0006) bila STORAGE_DRIVER=s3, selain itu volume lokal INVOICE_DIR.
// Berkas TIDAK pernah disajikan statis / lewat URL publik — hanya lewat endpoint ber-otorisasi di invoice-pdf.ts.
// Kunci content-addressed: dua render paralel menulis kunci berbeda (tidak saling menimpa); satu pemenang ditentukan oleh
// INSERT ... ON CONFLICT (invoice_id) DO NOTHING; objek pecundang dibuang. Tanpa kunci DB selama panggilan HTTP/IO.
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createObjectStore, fetchIntegrationStrict, HttpError, requireService, requireServiceOnly, resolveObjectStore, setIntegrationCaller, storageStartPolicy, type Db, type ObjectStore, type StorageRuntime } from '@rave/service-kit';
import type { FastifyInstance } from 'fastify';
import type { InvoiceLocale } from './invoice-doc.js';

export interface BlobStore {
  put(key: string, data: Buffer): Promise<void>;
  /** null = tidak ada. */
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
}

export const INVOICE_DIR = process.env.INVOICE_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'storage', 'invoices');
const KEY = /^invoices\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{64}\.pdf$/;
/** Batas keras ukuran PDF tersimpan (sama dengan batas render, invoice-pdf.ts INVOICE_PDF_MAX_BYTES). */
export const STORED_PDF_MAX_BYTES = 4 * 1024 * 1024;
const STALE_PART_MS = 3_600_000;

/** Sisa *.part (proses mati di tengah tulis) lebih tua dari 1 jam dihapus; berkas akhir (*.pdf) tidak pernah disentuh. Best-effort. */
async function sweepStaleParts(dir: string, now = Date.now()) {
  try {
    for (const n of await readdir(dir)) {
      if (!n.endsWith('.part')) continue;
      const st = await stat(join(dir, n)).catch(() => null);
      if (st && now - st.mtimeMs > STALE_PART_MS) await rm(join(dir, n), { force: true });
    }
  } catch {
    /* abaikan */
  }
}

export function localBlobStore(root = INVOICE_DIR): BlobStore {
  const pathOf = (key: string) => {
    if (!KEY.test(key)) throw new Error('Kunci storage invoice tidak valid');
    const p = normalize(join(root, key));
    if (!p.startsWith(normalize(root) + sep)) throw new Error('Kunci storage invoice tidak valid');
    return p;
  };
  return {
    async put(key, data) {
      const p = pathOf(key);
      await mkdir(dirname(p), { recursive: true, mode: 0o700 });
      const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
      try {
        const fh = await open(tmp, 'wx', 0o600); // 'wx': tidak pernah menimpa/mengikuti berkas yang sudah ada
        try {
          await fh.writeFile(data);
          await fh.sync(); // data durable sebelum rename
        } finally {
          await fh.close();
        }
        await rename(tmp, p); // atomik: pembaca tidak pernah melihat berkas separuh
        void sweepStaleParts(dirname(p));
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw e;
      }
    },
    async get(key) {
      try {
        return await readFile(pathOf(key));
      } catch (e: any) {
        if (e?.code === 'ENOENT') return null;
        throw e;
      }
    },
    remove: (key) => rm(pathOf(key), { force: true }),
  };
}

export function s3BlobStore(s: ObjectStore): BlobStore {
  return {
    put: (key, data) => s.put(key, data, data.length, 'application/pdf'),
    async get(key) {
      const o = await s.get(key);
      if (!o) return null;
      const parts: Buffer[] = [];
      for await (const c of o.stream) parts.push(c as Buffer);
      return Buffer.concat(parts);
    },
    remove: (key) => s.delete(key),
  };
}

let current: BlobStore | null = null;
let runtime: Omit<StorageRuntime, 'store'> | null = null;

/**
 * Tentukan backend invoice SEKALI saat start (dasbor > env; platform tak terjangkau → env + peringatan). Tidak ada hot-swap.
 * Dipanggil index.ts sebelum service menerima trafik; tes boleh melewatinya (invoiceStore() jatuh ke env).
 */
export async function initInvoiceStorage(policy: { attempts: number; delaysMs: number[] } = storageStartPolicy()): Promise<void> {
  setIntegrationCaller('finance');
  const { store: s3, ...rest } = await resolveObjectStore({ service: 'finance', fetchConfig: () => fetchIntegrationStrict('storage'), ...policy });
  runtime = rest;
  current = s3 ? s3BlobStore(s3) : localBlobStore();
}
/** Driver yang SEDANG aktif di proses finance (tanpa rahasia). */
export const invoiceStorageStatus = () => ({ service: 'finance', ...(runtime ?? { driver: process.env.STORAGE_DRIVER === 's3' ? 's3' : 'local', source: 'env', started_at: null }) });
export function storageStatusRoutes(app: FastifyInstance) {
  app.get('/internal/storage/status', { preHandler: requireService }, async () => invoiceStorageStatus());
}

/**
 * Statistik penyimpanan invoice untuk kartu Infrastruktur → Storage (platform). HANYA agregat — tidak ada nama berkas, kunci, atau isi.
 * Dihitung dari metadata `invoice_documents` (append-only, satu baris per PDF) sehingga murah & identik untuk driver local maupun s3
 * (tanpa ListBucket / pemindaian disk). Berkas lokal yang hilang dari disk tidak terdeteksi di sini (itu tugas verifikasi sha256 saat baca).
 */
export async function invoiceStats(db: Db) {
  const r = await db.one(`SELECT count(*)::int AS files, coalesce(sum(size_bytes), 0)::bigint AS bytes, max(rendered_at) AS latest_at FROM invoice_documents`);
  const st = invoiceStorageStatus();
  const s3 = st.driver === 's3';
  return {
    driver: st.driver,
    files: Number(r?.files ?? 0),
    bytes: Number(r?.bytes ?? 0),
    latest_at: r?.latest_at ? new Date(r.latest_at).toISOString() : null,
    bucket: s3 ? ((st as { bucket?: string }).bucket ?? null) : null,
    prefix: s3 ? 'invoices/' : null,
  };
}
export function invoiceStatsRoutes(app: FastifyInstance, db: Db) {
  app.get('/internal/invoices/stats', { preHandler: requireServiceOnly(db, 'invoices-stats') }, async () => invoiceStats(db));
}
export function invoiceStore(): BlobStore {
  if (!current) {
    const s3 = createObjectStore();
    current = s3 ? s3BlobStore(s3) : localBlobStore();
  }
  return current;
}
/** Hanya untuk tes. */
export function setInvoiceStoreForTest(s: BlobStore | null) {
  current = s;
}

export const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export const invoiceStorageKey = (invoiceId: string, sha: string) => `invoices/${invoiceId}/${sha}.pdf`;

const unavailable = () => new HttpError(503, 'Service Unavailable', 'Penyimpanan invoice sedang tidak tersedia, coba lagi sebentar');

export interface StoredInvoice {
  pdf: Buffer;
  sha256: string;
  locale: InvoiceLocale;
  /** true bila panggilan ini yang merender & menyimpan. */
  created: boolean;
}

/**
 * Berkas tersimpan untuk invoice, atau render-sekali-lalu-simpan (lazy-persist) bila belum ada. Idempoten & aman paralel.
 * `render` HANYA dipanggil bila belum ada baris; galatnya merambat (pemanggil memutuskan retry). Galat storage → 503 generik.
 * Baris ada tetapi objek hilang / hash tak cocok → 503 + log (JANGAN diam-diam merender versi lain: itu dokumen berbeda).
 */
export async function getOrPersistInvoicePdf(
  db: Db,
  invoiceId: string,
  locale: InvoiceLocale,
  render: () => Promise<Buffer>,
  opts: { store?: BlobStore; log?: { error: (o: object, m: string) => void } } = {},
): Promise<StoredInvoice> {
  const store = opts.store ?? invoiceStore();
  const read = async (row: any): Promise<StoredInvoice> => {
    if (!(Number(row.size_bytes) > 0) || Number(row.size_bytes) > STORED_PDF_MAX_BYTES) {
      opts.log?.error({ invoice: invoiceId, reason: 'ukuran metadata di luar batas' }, 'invoice PDF tersimpan tidak utuh');
      throw unavailable(); // jangan baca objek S3 tak terbatas ke memori
    }
    let buf: Buffer | null;
    try {
      buf = await store.get(row.storage_key);
    } catch {
      throw unavailable();
    }
    if (!buf || sha256Hex(buf) !== row.sha256 || buf.length !== Number(row.size_bytes)) {
      opts.log?.error({ invoice: invoiceId, reason: buf ? 'sha256/ukuran tidak cocok' : 'objek hilang' }, 'invoice PDF tersimpan tidak utuh');
      throw unavailable();
    }
    return { pdf: buf, sha256: row.sha256, locale: row.locale, created: false };
  };
  const existing = await db.one(`SELECT * FROM invoice_documents WHERE invoice_id=$1`, [invoiceId]);
  if (existing) return read(existing);

  const pdf = await render();
  const sha = sha256Hex(pdf);
  const key = invoiceStorageKey(invoiceId, sha);
  try {
    await store.put(key, pdf);
  } catch {
    throw unavailable();
  }
  let ins: any;
  try {
    ins = await db.one(
      `INSERT INTO invoice_documents (invoice_id, storage_key, sha256, size_bytes, locale) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (invoice_id) DO NOTHING RETURNING *`,
      [invoiceId, key, sha, pdf.length, locale],
    );
  } catch {
    // Galat DB (bukan konflik): objek kita yatim bila tidak ada baris yang menunjuknya. Hapus HANYA jika tak ada baris dengan kunci ini.
    const ref = await db.one(`SELECT 1 AS x FROM invoice_documents WHERE storage_key=$1`, [key]).catch(() => ({ x: 1 }));
    if (!ref) await store.remove(key).catch(() => undefined);
    throw unavailable();
  }
  if (ins) return { pdf, sha256: sha, locale, created: true };
  // Kalah balapan: pakai versi pemenang; buang objek kita bila berbeda (kunci content-addressed → aman, tak menyentuh milik pemenang).
  const winner = await db.one(`SELECT * FROM invoice_documents WHERE invoice_id=$1`, [invoiceId]);
  if (!winner) throw unavailable();
  if (winner.storage_key !== key) await store.remove(key).catch(() => undefined);
  return read(winner);
}
