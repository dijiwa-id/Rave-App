// #10 kriteria 3 — pencocokan nama pemilik rekening dengan nama KYC terverifikasi + keputusan tinjauan admin.
import { createHash } from 'node:crypto';
import { audit, conflict, forbidden, notFound, callService, type Client } from '@rave/service-kit';

export type BankReviewStatus = 'matched' | 'needs_review' | 'approved' | 'rejected' | 'legacy';
export type ReviewReason = 'name_mismatch' | 'organization' | 'kyc_name_unavailable';

/**
 * Sapaan & gelar. Dibuang hanya di UJUNG nama (awalan di depan, gelar belakang di belakang) dan tidak pernah sampai
 * nama kosong — token di tengah nama dianggap bagian nama. Token yang bisa jadi nama sungguhan (mas, sant, ...) tidak
 * dimasukkan sama sekali.
 */
const TITLES_STRONG = new Set([
  'bpk', 'bapak', 'ibu', 'sdr', 'sdri', 'saudara', 'saudari', 'mr', 'mrs', 'h', 'hj', 'haji', 'hajjah', 'dr', 'drg', 'drs', 'dra',
  'prof', 'kh', 'ust', 'ustadz', 'ustadzah',
  'sh', 'mh', 'msi', 'msc', 'mba', 'phd', 'skom', 'mkom', 'spd', 'mpd', 'ssos', 'msos', 'sfarm', 'sik', 'skep', 'sag', 'sak', 'sip',
  'spsi', 'mpsi', 'sikom', 'ssi', 'sst', 'sstp', 'ssn', 'ssen', 'amd', 'amk', 'str', 'skm', 'mkes', 'mhum', 'shum', 'shi', 'sthi', 'spt',
  'sked', 'mked', 'cpa',
]);
/** Ambigu dengan nama/inisial: hanya dibuang bila berada di awal (ir, tn, ny) atau di akhir (gelar belakang) dan bukan token pertama. */
const TITLES_PREFIX_ONLY = new Set(['ir', 'tn', 'ny', 'ms']);
const TITLES_SUFFIX_ONLY = new Set(['se', 'st', 'mm', 'mt', 'ak', 'sp', 'sn', 'ma', 'ca', 'lc']);

/** Token nama ternormalisasi (multiset, terurut): huruf kecil, tanpa aksen/tanda baca/gelar di ujung; urutan tidak dipakai. */
export function nameTokens(raw: string): string[] {
  const base = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'’`]/g, '') // "S.Kom" → "skom", "H." → "h", "O'Brien" → "obrien"
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const t = base ? base.split(/\s+/) : [];
  let lo = 0;
  let hi = t.length; // [lo, hi)
  while (hi - lo > 1 && (TITLES_STRONG.has(t[lo]) || TITLES_PREFIX_ONLY.has(t[lo]))) lo++;
  while (hi - lo > 1 && (TITLES_STRONG.has(t[hi - 1]) || TITLES_SUFFIX_ONLY.has(t[hi - 1]))) hi--;
  return t.slice(lo, hi).sort();
}

/**
 * Nama pemilik rekening sama dengan nama KYC? Dibandingkan sebagai multiset token ("Budi Budi" ≠ "Budi").
 * BATAS KONTROL: nama pemilik rekening DIKETIK pengguna, bukan hasil inquiry bank. Kontrol ini menangkap salah ketik dan
 * ketidakcocokan jujur; ia TIDAK mencegah rekening penampung yang disengaja. Kontrol kuat (inquiry nama rekening dari
 * bank/penyedia disbursement) ada di backlog.
 */
export function namesMatch(a: string, b: string): boolean {
  const x = nameTokens(a);
  const y = nameTokens(b);
  return x.length > 0 && x.length === y.length && x.every((t, i) => t === y[i]);
}

export interface ReviewVerdict {
  status: 'matched' | 'needs_review';
  reason: ReviewReason | null;
}

/** Keputusan awal saat rekening didaftarkan/diubah. `kycName` null = tidak dapat dibaca dari IAM. */
export function evaluateHolder(o: { isOrg: boolean; holder: string; kycName: string | null }): ReviewVerdict {
  if (o.isOrg) return { status: 'needs_review', reason: 'organization' }; // sampai ada KYB
  if (!o.kycName) return { status: 'needs_review', reason: 'kyc_name_unavailable' };
  return namesMatch(o.holder, o.kycName) ? { status: 'matched', reason: null } : { status: 'needs_review', reason: 'name_mismatch' };
}

/** Nama KYC terverifikasi dari IAM (jalur internal service-to-service). Gagal → null (jatuh ke needs_review). */
export async function fetchKycName(from: string, userId: string): Promise<string | null> {
  try {
    const r = await callService<{ verified: boolean; full_name: string | null }>(from, 'iam', `/internal/users/${encodeURIComponent(userId)}/kyc-name`);
    return r.verified && r.full_name ? r.full_name : null;
  } catch {
    return null;
  }
}

/**
 * Versi identitas rekening = hash(bank | hash nomor | nama pemilik persis). Dipakai (a) klien admin mengirimnya balik saat memutus
 * (menolak bila pemilik mengganti rekening/nama setelah admin melihat) dan (b) mengikat payout tertahan ke rekening yang diputus.
 */
export const accountVersion = (bank: string, numberHash: string, holder: string) =>
  createHash('sha256').update(`${bank}|${numberHash}|${holder}`).digest('hex');

/** Rekening boleh dipakai payout? (legacy tetap boleh agar payout lama tidak terblokir). */
export const payoutAllowed = (s: string | null | undefined) => !s || s === 'matched' || s === 'approved' || s === 'legacy';
export const payoutHeld = (s: string | null | undefined) => s === 'needs_review' || s === 'rejected';

export const BANK_HELD_MESSAGE = 'Rekening tujuan menunggu tinjauan admin finance (nama pemilik rekening belum cocok dengan nama KYC); payout ditahan sampai disetujui.';

/**
 * Keputusan admin atas rekening needs_review. Admin tidak boleh memutus rekening miliknya sendiri
 * (sebagai pemilik wallet atau anggota org pemilik wallet). Guard di DB: UPDATE … WHERE review_status='needs_review'.
 */
export async function decideBankAccount(
  c: Client,
  o: { partyId: string; decision: 'approve' | 'reject'; note: string | null; version: string; actorId: string; actorOrgIds: string[]; ip?: string },
) {
  if (o.partyId === o.actorId || o.actorOrgIds.includes(o.partyId)) throw forbidden('Tidak boleh memutus tinjauan rekening milik sendiri; minta admin finance lain.');
  const cur = (await c.query(`SELECT * FROM bank_accounts WHERE party_id=$1 FOR UPDATE`, [o.partyId])).rows[0];
  if (!cur) throw notFound('Rekening');
  if (cur.review_status !== 'needs_review') throw conflict(`Rekening berstatus ${cur.review_status}, bukan menunggu tinjauan`);
  // TOCTOU: admin memutus apa yang ia lihat. Rekening/nama berubah sejak itu → 409, admin memuat ulang antrean.
  const version = accountVersion(cur.bank, cur.number_hash, cur.holder);
  if (o.version !== version) throw conflict('Rekening berubah sejak Anda membukanya (bank/nomor/nama pemilik). Muat ulang antrean lalu periksa lagi.');
  const next = o.decision === 'approve' ? 'approved' : 'rejected';
  const r = await c.query(
    `UPDATE bank_accounts SET review_status=$2, reviewed_by=$3, reviewed_at=now(), review_note=$4, updated_at=now()
     WHERE party_id=$1 AND review_status='needs_review' RETURNING party_id`,
    [o.partyId, next, o.actorId, o.note],
  );
  if (!r.rowCount) throw conflict('Rekening sudah diputus oleh admin lain');
  // Payout yang tertahan untuk nomor rekening yang sama ikut keputusan (approve → bisa lanjut; reject → tetap tertahan, admin menolaknya manual).
  const moved = await c.query(`UPDATE payouts SET bank_review=$3 WHERE party_id=$1 AND bank_hash=$2 AND bank_review='needs_review'`, [o.partyId, version, next]);
  await audit(c, {
    actorId: o.actorId,
    action: `bank_account.review_${next}`,
    entity: 'bank_account',
    entityId: o.partyId,
    data: { decision: o.decision, note: o.note, previous: cur.review_status, reason: cur.review_reason, bank: cur.bank, number: cur.number_masked, holder: cur.holder, payouts_affected: moved.rowCount },
    ip: o.ip,
  });
  return { party_id: o.partyId, review_status: next, payouts_affected: moved.rowCount ?? 0 };
}

/**
 * Daftarkan/ubah rekening milik wallet (dalam transaksi pemanggil, setelah kunci wallet). Pencocokan nama diulang bila
 * nomor, bank, atau nama pemilik berubah; bila tak berubah status lama dipertahankan (mis. legacy/approved/rejected).
 * Penggantian NOMOR (bukan pendaftaran pertama) memulai masa tunggu (`changedAt`) — logika §11.5 yang sudah ada.
 */
export async function upsertBankAccount(
  c: Client,
  o: { partyId: string; bank: string; holder: string; hash: string; masked: string; numberEnc: string | null; isOrg: boolean; kycName: string | null; actorId: string; ip?: string },
): Promise<{ reviewStatus: BankReviewStatus; changedAt: Date | null }> {
  const prev = (await c.query(`SELECT number_hash, holder, bank, changed_at, review_status FROM bank_accounts WHERE party_id=$1 FOR UPDATE`, [o.partyId])).rows[0];
  let changedAt: Date | null = prev?.changed_at ? new Date(prev.changed_at) : null;
  const numberChanged = !prev || prev.number_hash !== o.hash;
  const identityChanged = numberChanged || prev.holder !== o.holder || prev.bank !== o.bank;
  let reviewStatus: BankReviewStatus = prev?.review_status ?? 'matched';
  if (identityChanged) {
    const changed = !!prev && numberChanged;
    const verdict = evaluateHolder({ isOrg: o.isOrg, holder: o.holder, kycName: o.kycName });
    reviewStatus = verdict.status;
    const r = await c.query(
      `INSERT INTO bank_accounts (party_id, bank, number_masked, number_hash, holder, verified_at, changed_at, number_enc, review_status, review_reason)
       VALUES ($1,$2,$3,$4,$5, now(), NULL, $7, $8, $9)
       ON CONFLICT (party_id) DO UPDATE SET bank=$2, number_masked=$3, number_hash=$4, holder=$5, verified_at=now(), updated_at=now(), number_enc=$7,
         review_status=$8, review_reason=$9, reviewed_by=NULL, reviewed_at=NULL, review_note=NULL,
         changed_at = CASE WHEN $6 THEN now() ELSE bank_accounts.changed_at END
       RETURNING changed_at`,
      [o.partyId, o.bank, o.masked, o.hash, o.holder, changed, o.numberEnc, verdict.status, verdict.reason],
    );
    changedAt = r.rows[0]?.changed_at ? new Date(r.rows[0].changed_at) : null;
    await audit(c, {
      actorId: o.actorId,
      action: changed ? 'bank_account.change' : 'bank_account.register',
      entity: 'party',
      entityId: o.partyId,
      data: { bank: o.bank, number: o.masked, review_status: verdict.status, review_reason: verdict.reason },
      ip: o.ip,
    });
  }
  return { reviewStatus, changedAt };
}
