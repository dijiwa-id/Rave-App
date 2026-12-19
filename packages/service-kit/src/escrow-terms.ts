import { audit } from './helpers.js';
import { unprocessable } from './errors.js';
import { settings } from './settings.js';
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

export type EscrowTermsAction = 'offer.send' | 'booking.create' | 'offer.accept' | 'contract.sign' | 'escrow.pay' | 'booking.cancel' | 'release.confirm';

export const activeEscrowTermsVersion = (): string => String(settings.get(ESCROW_TERMS_SETTING) ?? '').trim();

type Req = { body?: unknown; ip?: string; headers?: Record<string, unknown>; user?: { sub: string } | null };

/** Versi yang dikirim klien (body mentah — skema zod membuang kunci tak dikenal). */
export function sentEscrowTermsVersion(req: Req): string {
  const v = (req.body as { accept_escrow_terms_version?: unknown } | null | undefined)?.accept_escrow_terms_version;
  return typeof v === 'string' ? v.trim() : '';
}

/** Lempar 422 bila versi aktif terisi dan tidak cocok. Mengembalikan versi aktif ('' = gerbang tidak aktif). Tanpa tulis DB. */
export function assertEscrowTerms(req: Req): string {
  const active = activeEscrowTermsVersion();
  if (!active) return '';
  if (sentEscrowTermsVersion(req) !== active)
    throw unprocessable('Setujui Syarat & Ketentuan Escrow & Layanan Kontrak Artis–Promotor sebelum melanjutkan transaksi ini', { code: ESCROW_TERMS_REQUIRED, escrow_terms_version: active });
  return active;
}

/** Cek + catat persetujuan pada `tx` (HARUS koneksi transaksi aksi). Versi kosong → no-op. */
export async function requireEscrowTerms(
  tx: Client | Db,
  req: Req,
  e: { action: EscrowTermsAction; entity: 'booking' | 'contract' | 'invoice'; entityId: string; role?: string | null; context?: Record<string, unknown> },
): Promise<string> {
  const version = assertEscrowTerms(req);
  if (!version) return '';
  await audit(tx, {
    actorId: req.user?.sub ?? null,
    action: ESCROW_TERMS_AUDIT_ACTION,
    entity: e.entity,
    entityId: e.entityId,
    ip: req.ip,
    data: { version, action: e.action, role: e.role ?? null, user_agent: String(req.headers?.['user-agent'] ?? '').slice(0, 300) || null, ...e.context },
  });
  return version;
}
