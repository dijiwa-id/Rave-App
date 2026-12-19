import { audit } from './helpers.js';
import { unprocessable } from './errors.js';
import { settings } from './settings.js';
import { config } from './config.js';
import type { Client, Db } from './db.js';

/**
 * Gerbang "S&K Escrow & Layanan Kontrak Artis-Promotor" (#115 bagian D). Dicentang pada SETIAP transaksi artis-promotor:
 * kirim penawaran/booking, tanda tangan kontrak, bayar escrow (DP/pelunasan), pembatalan/denda, konfirmasi pencairan.
 *
 * Aturan: `legal.escrow_terms_version` kosong → tidak ada efek (perilaku lama, tanpa tulisan apa pun). Terisi → body wajib
 * membawa `accept_escrow_terms_version` PERSIS sama; selain itu 422 `ESCROW_TERMS_REQUIRED` + versi aktif. Persetujuan dicatat
 * per transaksi di `audit_logs` (append-only, trigger forbid_mutation) pada koneksi/transaksi yang sama dengan aksinya —
 * ditolak/gagal → ikut rollback, tidak ada catatan palsu.
 */
export const ESCROW_TERMS_REQUIRED = 'ESCROW_TERMS_REQUIRED';
export const ESCROW_TERMS_SETTING = 'legal.escrow_terms_version';
export const ESCROW_TERMS_AUDIT_ACTION = 'escrow_terms.accept';
/** Pendamping versi: SHA-256 naskah yang tayang untuk versi aktif (bukti isi yang disetujui). */
export const ESCROW_TERMS_SHA_SETTING = 'legal.escrow_terms_sha256';

export type EscrowTermsAction = 'offer.send' | 'booking.create' | 'offer.accept' | 'contract.sign' | 'escrow.pay' | 'booking.cancel' | 'release.confirm';

export const activeEscrowTermsVersion = (): string => String(settings.get(ESCROW_TERMS_SETTING) ?? '').trim();
export const activeEscrowTermsSha256 = (): string | null => String(settings.get(ESCROW_TERMS_SHA_SETTING) ?? '').trim().toLowerCase() || null;

let warnedEmpty = false;
/** Fail-open disengaja saat kosong; di produksi beri peringatan SEKALI per proses agar tidak terlewat saat go-live (docs/GO-LIVE.md). */
function warnIfEmptyInProd() {
  if (warnedEmpty || config.isDev) return;
  warnedEmpty = true;
  console.warn(`[escrow-terms] PERINGATAN: ${ESCROW_TERMS_SETTING} kosong di produksi — transaksi artis–promotor berjalan TANPA persetujuan S&K Escrow.`);
}

type Req = { body?: unknown; ip?: string; headers?: Record<string, unknown>; user?: { sub: string } | null };

/** Versi yang dikirim klien (body mentah — skema zod membuang kunci tak dikenal). */
export function sentEscrowTermsVersion(req: Req): string {
  const v = (req.body as { accept_escrow_terms_version?: unknown } | null | undefined)?.accept_escrow_terms_version;
  return typeof v === 'string' ? v.trim() : '';
}

/** Lempar 422 bila versi aktif terisi dan tidak cocok. Mengembalikan versi aktif ('' = gerbang tidak aktif). Tanpa tulis DB. */
export function assertEscrowTerms(req: Req): string {
  const active = activeEscrowTermsVersion();
  if (!active) {
    warnIfEmptyInProd();
    return '';
  }
  if (sentEscrowTermsVersion(req) !== active)
    throw unprocessable('Setujui Syarat & Ketentuan Escrow & Layanan Kontrak Artis–Promotor sebelum melanjutkan transaksi ini', { code: ESCROW_TERMS_REQUIRED, escrow_terms_version: active });
  return active;
}

/** Cek + catat persetujuan pada `tx` (HARUS koneksi transaksi aksi). Versi kosong → no-op. */
export async function requireEscrowTerms(
  tx: Client | Db,
  req: Req,
  e: {
    action: EscrowTermsAction;
    entity: 'booking' | 'contract' | 'invoice';
    entityId: string;
    role?: string | null;
    /** Objek yang disetujui (jumlah, hash dokumen, id penawaran, org & peran) — ikut menjadi bukti. */
    context?: Record<string, unknown>;
    /** Catat SEKALI per (entitas, aksi, pengguna, versi): untuk aksi yang bisa diulang tanpa efek (checkout). Butuh `tx` berupa koneksi transaksi. */
    once?: boolean;
  },
): Promise<string> {
  const version = assertEscrowTerms(req);
  if (!version) return '';
  if (e.once) {
    const uid = req.user?.sub ?? '';
    await (tx as any).query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`escrow_terms:${e.entityId}:${uid}:${version}`]);
    const dup = await (tx as any).query(
      `SELECT 1 FROM audit_logs WHERE action=$1 AND entity=$2 AND entity_id=$3 AND actor_id=$4 AND data->>'version'=$5 AND data->>'action'=$6 LIMIT 1`,
      [ESCROW_TERMS_AUDIT_ACTION, e.entity, e.entityId, uid, version, e.action],
    );
    if ((dup.rows ?? dup).length > 0) return version;
  }
  await audit(tx, {
    actorId: req.user?.sub ?? null,
    action: ESCROW_TERMS_AUDIT_ACTION,
    entity: e.entity,
    entityId: e.entityId,
    ip: req.ip,
    data: { version, text_sha256: activeEscrowTermsSha256(), action: e.action, role: e.role ?? null, user_agent: String(req.headers?.['user-agent'] ?? '').slice(0, 300) || null, ...e.context },
  });
  return version;
}
