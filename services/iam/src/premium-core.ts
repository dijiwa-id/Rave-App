// RAVE Premium — logika masa member di iam (satu-satunya penulis users.member_*). Dipakai consumer event finance,
// rute Premium (masa coba, Duo, pelajar), back office (pemberian manual) dan penghapusan akun.
// Aturan kunci baris: pemilik Duo SELALU dikunci sebelum anggotanya (hindari deadlock antar jalur).
import { createHmac } from 'node:crypto';
import { extendMembership, type BillingCycle, type MemberSource, type PremiumPlan } from '@rave/domain';
import { config, publish, type Client } from '@rave/service-kit';

type MemberType = 'FREE' | 'INDIVIDUAL' | 'STUDENT' | 'DUO';
type Reason = NonNullable<import('@rave/domain').DomainEvents['iam.user.member_changed']['reason']>;
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Premium efektif (sama dengan memberActive di core.ts; disalin agar modul ini tidak bergantung pada core). */
export function isActive(u: { member_type?: string | null; member_until?: string | Date | null }, now = Date.now()): boolean {
  if (!u.member_type || u.member_type === 'FREE') return false;
  return !u.member_until || new Date(u.member_until).getTime() > now;
}

export async function lockUser(tx: Client, id: string) {
  return (await tx.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [id])).rows[0] as any;
}

/** Tulis masa member + iam.user.member_changed dalam transaksi yang sama (outbox). */
export async function setMember(
  tx: Client,
  userId: string,
  m: { type: MemberType; until: Date | null; paidUntil: Date | null; source: MemberSource | null; touchSince: boolean },
  reason: Reason,
  extra: { periodStart?: Date | null; orderId?: string | null; by?: string | null } = {},
) {
  const r = (
    await tx.query(
      `UPDATE users SET member_type = $2, member_until = $3, member_paid_until = $4, member_source = $5, premium = $2 <> 'FREE',
              member_updated_at = CASE WHEN $6 THEN now() ELSE member_updated_at END, member_updated_by = $7, updated_at = now()
        WHERE id = $1 RETURNING id, member_type, member_until, member_paid_until, member_source`,
      [userId, m.type, m.until, m.paidUntil, m.source, m.touchSince, extra.by ?? null],
    )
  ).rows[0];
  await publish(tx, 'iam.user.member_changed', userId, {
    userId,
    memberType: m.type,
    memberUntil: iso(m.until),
    premium: m.type !== 'FREE',
    reason,
    source: m.source,
    paidUntil: iso(m.paidUntil),
    ...(extra.periodStart !== undefined ? { periodStart: iso(extra.periodStart) } : {}),
    ...(extra.orderId ? { orderId: extra.orderId } : {}),
  });
  return r;
}

const toFree = { type: 'FREE' as const, until: null, paidUntil: null, source: null, touchSince: true };

/** Akhiri satu Duo (anggota turun ke FREE bila masanya memang dari Duo). Pemilik harus sudah dikunci pemanggil. */
export async function endDuo(tx: Client, link: any, status: 'REVOKED' | 'LEFT' | 'ENDED', reason: string) {
  const up = await tx.query(`UPDATE duo_invites SET status = $2, ended_at = now(), end_reason = $3 WHERE id = $1 AND status = 'ACCEPTED' RETURNING *`, [link.id, status, reason]);
  if (!up.rowCount) return;
  const m = await lockUser(tx, link.member_id);
  if (m && !m.deleted_at && m.member_source === 'DUO') await setMember(tx, m.id, toFree, 'DUO_ENDED');
  await publish(tx, 'iam.premium.duo_changed', link.owner_id, { inviteId: link.id, ownerId: link.owner_id, memberId: link.member_id, status, memberName: m?.display_name ?? null });
}

/**
 * Selaraskan Duo setelah masa member pemilik berubah (pemilik sudah dikunci): pemilik tidak lagi Duo aktif → anggota
 * keluar (FREE) & undangan menunggu dibatalkan; masih Duo → masa anggota = masa pemilik.
 */
export async function syncDuo(tx: Client, ownerId: string) {
  const owner = (await tx.query(`SELECT * FROM users WHERE id = $1`, [ownerId])).rows[0];
  const ok = !!owner && !owner.deleted_at && owner.member_type === 'DUO' && owner.member_source !== 'DUO' && isActive(owner);
  const link = (await tx.query(`SELECT * FROM duo_invites WHERE owner_id = $1 AND status = 'ACCEPTED'`, [ownerId])).rows[0];
  if (!ok) {
    await tx.query(`UPDATE duo_invites SET status = 'CANCELLED', ended_at = now(), end_reason = 'Paket Duo pemilik tidak aktif' WHERE owner_id = $1 AND status = 'PENDING'`, [ownerId]);
    if (link) await endDuo(tx, link, 'ENDED', 'Paket Duo pemilik berakhir/berganti');
    return;
  }
  if (!link) return;
  const m = await lockUser(tx, link.member_id);
  if (!m || m.deleted_at || m.member_source !== 'DUO') return;
  if (iso(m.member_until) !== iso(owner.member_until) || iso(m.member_paid_until) !== iso(owner.member_paid_until) || m.member_type !== 'DUO')
    await setMember(tx, m.id, { type: 'DUO', until: owner.member_until, paidUntil: owner.member_paid_until, source: 'DUO', touchSince: false }, 'DUO_SYNC');
}

/**
 * Setelah masa member diubah di luar alur langganan (Super Admin, hapus akun): selaraskan Duo pemilik, dan bila akun
 * ini anggota Duo yang masanya kini bukan dari Duo → keluarkan dari Duo (tanpa mengubah masa barunya).
 */
export async function afterManualMemberChange(tx: Client, userId: string) {
  await syncDuo(tx, userId);
  const asMember = (await tx.query(`SELECT * FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED'`, [userId])).rows[0];
  const u = (await tx.query(`SELECT member_source, deleted_at FROM users WHERE id = $1`, [userId])).rows[0];
  if (asMember && (u?.deleted_at || u?.member_source !== 'DUO')) {
    await tx.query(`UPDATE duo_invites SET status = 'ENDED', ended_at = now(), end_reason = 'Masa member anggota diubah tim RAVE / akun dihapus' WHERE id = $1 AND status = 'ACCEPTED'`, [asMember.id]);
    await publish(tx, 'iam.premium.duo_changed', asMember.owner_id, { inviteId: asMember.id, ownerId: asMember.owner_id, memberId: userId, status: 'ENDED', memberName: null });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Consumer event finance (idempoten; efek di transaksi handler)
// ---------------------------------------------------------------------------------------------------------------------

/** finance.premium.paid → perpanjang masa dari max(sekarang, akhir masa berbayar berjalan). Sekali per pesanan. */
export async function applyPremiumPaid(tx: Client, p: { orderId: string; userId: string; plan: PremiumPlan; cycle: BillingCycle }, now = new Date()) {
  const fresh = await tx.query(`INSERT INTO premium_applied (order_id, user_id, plan, cycle) VALUES ($1,$2,$3,$4) ON CONFLICT (order_id) DO NOTHING RETURNING order_id`, [
    p.orderId,
    p.userId,
    p.plan,
    p.cycle,
  ]);
  if (!fresh.rowCount) return 'DUPLICATE';
  const u = await lockUser(tx, p.userId);
  if (!u || u.deleted_at) return 'NO_USER';
  // Anggota Duo yang membayar langganan sendiri: keluar dari Duo, masa sendiri mulai sekarang (masa Duo milik pemilik).
  if (u.member_source === 'DUO') {
    const link = (await tx.query(`SELECT * FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED'`, [u.id])).rows[0];
    if (link) {
      await tx.query(`UPDATE duo_invites SET status = 'LEFT', ended_at = now(), end_reason = 'Anggota berlangganan sendiri' WHERE id = $1`, [link.id]);
      await publish(tx, 'iam.premium.duo_changed', link.owner_id, { inviteId: link.id, ownerId: link.owner_id, memberId: u.id, status: 'LEFT', memberName: u.display_name });
    }
  }
  const ext = extendMembership(u, p.cycle, now);
  if (!ext) return 'UNLIMITED'; // Premium tanpa batas (pemberian tim RAVE) — tidak diubah
  const wasActive = isActive(u, now.getTime());
  await tx.query(`UPDATE premium_applied SET period_start = $2, period_end = $3 WHERE order_id = $1`, [p.orderId, ext.start, ext.until]);
  await tx.query(`UPDATE premium_trials SET converted_at = coalesce(converted_at, now()) WHERE user_id = $1`, [u.id]);
  await setMember(
    tx,
    u.id,
    // `member_updated_at` (awal masa untuk estimasi pool royalti) hanya bergeser bila jenis berubah / masa baru dimulai.
    { type: p.plan, until: ext.until, paidUntil: ext.until, source: 'SUBSCRIPTION', touchSince: !wasActive || u.member_type !== p.plan },
    'SUBSCRIPTION',
    { periodStart: ext.start, orderId: p.orderId },
  );
  await syncDuo(tx, u.id);
  return 'APPLIED';
}

/** finance.premium.grace → akses diperpanjang sampai akhir tenggang, hanya untuk periode yang sama dan tidak memendekkan. */
export async function applyPremiumGrace(tx: Client, p: { userId: string; periodEnd: string; graceUntil: string }) {
  const u = await lockUser(tx, p.userId);
  if (!u || u.deleted_at || u.member_source !== 'SUBSCRIPTION' || !u.member_paid_until) return 'SKIP';
  if (Math.abs(new Date(u.member_paid_until).getTime() - new Date(p.periodEnd).getTime()) > 1000) return 'SKIP'; // periode lain (sudah diperpanjang)
  const grace = new Date(p.graceUntil);
  if (u.member_until && new Date(u.member_until).getTime() >= grace.getTime()) return 'SKIP';
  await setMember(tx, u.id, { type: u.member_type, until: grace, paidUntil: u.member_paid_until, source: 'SUBSCRIPTION', touchSince: false }, 'GRACE');
  await syncDuo(tx, u.id);
  return 'APPLIED';
}

/** finance.premium.ended → FREE bila masa berasal dari langganan dan tidak ada masa berbayar tersisa. */
export async function applyPremiumEnded(tx: Client, p: { userId: string }, now = new Date()) {
  const u = await lockUser(tx, p.userId);
  if (!u || u.deleted_at || u.member_source !== 'SUBSCRIPTION') return 'SKIP';
  const paid = u.member_paid_until ?? u.member_until;
  if (paid && new Date(paid).getTime() > now.getTime()) return 'SKIP';
  await setMember(tx, u.id, toFree, 'ENDED');
  await syncDuo(tx, u.id);
  return 'APPLIED';
}

// ---------------------------------------------------------------------------------------------------------------------
// Masa coba: sidik identitas
// ---------------------------------------------------------------------------------------------------------------------
const trialKey = () => process.env.KYC_KEY ?? `${config.jwtSecret}:kyc`;
/** HMAC email/nomor ternormalisasi — tidak dapat dibalik tanpa kunci server; dipakai hanya untuk "sudah pernah coba". */
export function identityHashes(u: { email?: string | null; phone?: string | null }): string[] {
  const out: string[] = [];
  if (u.email) out.push(createHmac('sha256', trialKey()).update(`trial:email:${String(u.email).trim().toLowerCase()}`).digest('hex'));
  if (u.phone) out.push(createHmac('sha256', trialKey()).update(`trial:phone:${String(u.phone).replace(/\s/g, '')}`).digest('hex'));
  return out;
}
