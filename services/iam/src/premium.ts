// RAVE Premium (B2C) — bagian iam: masa coba, verifikasi pelajar, Duo, back office pelajar, dan endpoint internal untuk
// finance (kelayakan checkout & laporan). Tagihan & siklus langganan dimiliki finance (services/finance/src/premium.ts).
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { PREMIUM_SETTING, studentValidUntil } from '@rave/domain';
import {
  audit,
  badRequest,
  brandedEmail,
  conflict,
  decryptField,
  encryptField,
  forbidden,
  HttpError,
  isSuperAdmin,
  notFound,
  publicWebUrl,
  publish,
  requireAuth,
  requirePermission,
  requireService,
  sendEmail,
  settings,
  unprocessable,
  uuidv7,
  z,
  type Client,
  type Db,
  type Job,
  type ServiceContext,
} from '@rave/service-kit';
import { afterManualMemberChange, endDuo, identityHashes, isActive, lockUser, setMember } from './premium-core.js';

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const num = (k: string) => settings.num(k);
const DAY = 86_400_000;
export const DUO_INVITE_DAYS = 14;
export const STUDENT_DOC_MAX_BYTES = 2 * 1024 * 1024;
/** Pengajuan pelajar yang tidak ditinjau dalam N hari dibatalkan otomatis & buktinya dihapus (data minimum). */
export const STUDENT_PENDING_TTL_DAYS = 30;
const DOC_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
const DOC_EXT: Record<(typeof DOC_TYPES)[number], string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };

type Q = Client | Db;
const rows = async (q: Q, sql: string, p: unknown[] = []) => {
  const r: any = await (q as any).query(sql, p);
  return (Array.isArray(r) ? r : r.rows) as any[];
};
const maskEmail = (e: string | null | undefined) => {
  if (!e) return null;
  const [n, d] = e.split('@');
  return `${n.slice(0, 2)}${'*'.repeat(Math.max(1, n.length - 2))}@${d}`;
};

/** Penjualan Premium dibuka (Super Admin tetap boleh untuk uji pembayaran sungguhan sebelum dibuka). */
export function salesOpen(u: Parameters<typeof isSuperAdmin>[0]) {
  return settings.bool(PREMIUM_SETTING.enabled) || isSuperAdmin(u);
}

/** Cocokkan isi berkas dengan jenis yang diklaim (magic bytes) — bukan sekadar percaya content_type klien. */
export function sniffDocument(buf: Buffer): (typeof DOC_TYPES)[number] | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 4 && buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Status per pengguna
// ---------------------------------------------------------------------------------------------------------------------

export async function studentState(q: Q, userId: string, now = new Date()) {
  const list = await rows(q, `SELECT * FROM student_verifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [userId]);
  const pending = list.find((r) => r.status === 'PENDING');
  const approved = list.filter((r) => r.status === 'APPROVED').sort((a, b) => new Date(b.valid_until).getTime() - new Date(a.valid_until).getTime())[0];
  const valid = !!approved && new Date(approved.valid_until).getTime() > now.getTime();
  const last = list[0];
  const status = pending ? 'PENDING' : valid ? 'APPROVED' : approved ? 'EXPIRED' : last?.status === 'REJECTED' ? 'REJECTED' : 'NONE';
  return {
    status: status as 'NONE' | 'PENDING' | 'APPROVED' | 'EXPIRED' | 'REJECTED',
    verified: valid,
    valid_until: approved ? new Date(approved.valid_until).toISOString() : null,
    institution: (pending ?? approved ?? last)?.institution ?? null,
    pending_id: pending?.id ?? null,
    submitted_at: pending?.created_at ?? null,
    rejection_reason: !pending && !valid && last?.status === 'REJECTED' ? last.reason : null,
  };
}

export async function trialState(q: Q, u: any, now = new Date()) {
  const days = Math.max(0, Math.round(num(PREMIUM_SETTING.trialDays)));
  const own = (await rows(q, `SELECT * FROM premium_trials WHERE user_id = $1`, [u.id]))[0];
  const hashes = identityHashes(u);
  const byIdentity = hashes.length ? (await rows(q, `SELECT 1 FROM premium_trial_identities WHERE identity_hash = ANY($1::text[]) LIMIT 1`, [hashes])).length > 0 : false;
  const paidBefore = (await rows(q, `SELECT 1 FROM premium_applied WHERE user_id = $1 LIMIT 1`, [u.id])).length > 0;
  let reason: string | null = null;
  if (days <= 0) reason = 'Masa coba tidak tersedia saat ini';
  else if (own || byIdentity) reason = 'Masa coba sudah pernah dipakai';
  else if (paidBefore) reason = 'Masa coba hanya untuk pelanggan baru';
  else if (isActive(u, now.getTime())) reason = 'Akun Anda sudah Premium';
  else if (!hashes.length) reason = 'Tautkan email atau nomor WhatsApp terlebih dahulu';
  return {
    days,
    used: !!own || byIdentity,
    available: !reason,
    reason,
    started_at: own?.started_at ?? null,
    ends_at: own?.ends_at ?? null,
  };
}

export async function duoState(q: Q, u: any, now = new Date()) {
  const asOwner = (await rows(q, `SELECT d.*, m.display_name AS member_name, m.email AS member_email FROM duo_invites d LEFT JOIN users m ON m.id = d.member_id WHERE d.owner_id = $1 AND d.status IN ('PENDING','ACCEPTED')`, [u.id]));
  const accepted = asOwner.find((r) => r.status === 'ACCEPTED');
  const pending = asOwner.find((r) => r.status === 'PENDING' && new Date(r.expires_at).getTime() > now.getTime());
  const asMember = (await rows(q, `SELECT d.*, o.display_name AS owner_name FROM duo_invites d JOIN users o ON o.id = d.owner_id WHERE d.member_id = $1 AND d.status = 'ACCEPTED'`, [u.id]))[0];
  const invitations = u.email
    ? await rows(
        q,
        `SELECT d.id, d.expires_at, d.created_at, o.display_name AS owner_name FROM duo_invites d JOIN users o ON o.id = d.owner_id
          WHERE d.email = $1 AND d.status = 'PENDING' AND d.expires_at > now() AND d.owner_id <> $2 ORDER BY d.created_at DESC LIMIT 5`,
        [String(u.email).toLowerCase(), u.id],
      )
    : [];
  const isOwner = u.member_type === 'DUO' && u.member_source !== 'DUO' && isActive(u, now.getTime());
  return {
    role: asMember ? ('MEMBER' as const) : isOwner ? ('OWNER' as const) : null,
    can_invite: isOwner && !accepted,
    owner: asMember ? { user_id: asMember.owner_id, display_name: asMember.owner_name, joined_at: asMember.accepted_at } : null,
    member: accepted ? { user_id: accepted.member_id, display_name: accepted.member_name, email: maskEmail(accepted.member_email), joined_at: accepted.accepted_at } : null,
    pending_invite: pending ? { id: pending.id, email: pending.email, created_at: pending.created_at, expires_at: pending.expires_at } : null,
    invitations: invitations.map((r) => ({ id: r.id, owner_name: r.owner_name, created_at: r.created_at, expires_at: r.expires_at })),
  };
}

/** Kelayakan & status member untuk finance (checkout, halaman Premium) — dibaca terkini dari iam. */
export async function premiumProfile(q: Q, userId: string) {
  const u = (await rows(q, `SELECT * FROM users WHERE id = $1`, [userId]))[0];
  if (!u) return null;
  const until = u.member_until ? new Date(u.member_until).toISOString() : null;
  return {
    user_id: u.id,
    deleted: !!u.deleted_at,
    member_type: u.member_type as string,
    member_until: until,
    member_paid_until: u.member_paid_until ? new Date(u.member_paid_until).toISOString() : null,
    member_source: (u.member_source as string | null) ?? null,
    active: !u.deleted_at && isActive(u),
    unlimited: !u.deleted_at && isActive(u) && !until,
    trial: await trialState(q, u),
    student: await studentState(q, u.id),
    duo: await duoState(q, u),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rute
// ---------------------------------------------------------------------------------------------------------------------

export async function premiumRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // ---- Internal (finance) ----
  app.get('/internal/premium/users/:id', { preHandler: requireService }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Pengguna');
    const p = await premiumProfile(db, id);
    if (!p) throw notFound('Pengguna');
    return p;
  });

  // Nama & email untuk daftar langganan back office (finance tidak menyimpan data pribadi pelanggan).
  app.post('/internal/premium/users/brief', { preHandler: requireService }, async (req) => {
    const b = z.object({ ids: z.array(z.string().uuid()).max(500) }).parse(req.body);
    if (!b.ids.length) return { data: [] };
    const r = await db.query(`SELECT id, display_name, email, member_type, member_until, member_source, deleted_at FROM users WHERE id = ANY($1::uuid[])`, [b.ids]);
    return { data: r.map((x) => ({ id: x.id, display_name: x.display_name, email: x.email, member_type: x.member_type, member_until: x.member_until, member_source: x.member_source, deleted: !!x.deleted_at })) };
  });

  // Statistik masa coba, Duo & antrean pelajar (laporan Premium di finance).
  app.get('/internal/premium/stats', { preHandler: requireService }, async () => {
    const t = await db.one(
      `SELECT count(*)::int AS trials_total,
              count(*) FILTER (WHERE ends_at > now() AND converted_at IS NULL)::int AS trials_active,
              count(*) FILTER (WHERE converted_at IS NOT NULL)::int AS trials_converted,
              count(*) FILTER (WHERE started_at > now() - interval '30 days')::int AS trials_30d,
              count(*) FILTER (WHERE converted_at > now() - interval '30 days')::int AS conversions_30d,
              count(*) FILTER (WHERE ends_at <= now())::int AS trials_ended
         FROM premium_trials`,
    );
    const d = await db.one(`SELECT count(*)::int AS duo_members FROM duo_invites WHERE status = 'ACCEPTED'`);
    const s = await db.one(`SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS student_pending, count(*) FILTER (WHERE status = 'APPROVED' AND valid_until > now())::int AS student_verified FROM student_verifications`);
    const m = await db.query(
      `SELECT member_type, coalesce(member_source, 'ADMIN') AS source, count(*)::int AS n FROM users
        WHERE deleted_at IS NULL AND member_type <> 'FREE' AND (member_until IS NULL OR member_until > now()) GROUP BY 1, 2`,
    );
    return { ...t, ...d, ...s, members: m };
  });

  await app.register(async (s) => {
    s.addHook('preHandler', requireAuth);

    // ---- Masa coba (sekali per akun & per email/nomor) ----
    s.post('/v1/premium/trial', async (req, reply) => {
      const uid = req.user!.sub;
      if (!salesOpen(req.user)) throw conflict('Pembelian Premium belum dibuka', { code: 'PREMIUM_CLOSED' });
      const days = Math.max(0, Math.round(num(PREMIUM_SETTING.trialDays)));
      if (days <= 0) throw conflict('Masa coba tidak tersedia saat ini', { code: 'TRIAL_UNAVAILABLE' });
      const out = await db
        .tx(async (tx) => {
          const u = await lockUser(tx, uid);
          if (!u || u.deleted_at) throw notFound('Pengguna');
          const st = await trialState(tx, u);
          if (!st.available) throw conflict(st.reason ?? 'Masa coba tidak tersedia', { code: 'TRIAL_UNAVAILABLE' });
          if ((await rows(tx, `SELECT 1 FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED'`, [uid])).length) throw conflict('Anda sedang tergabung di Duo', { code: 'TRIAL_UNAVAILABLE' });
          const now = new Date();
          const ends = new Date(now.getTime() + days * DAY);
          await tx.query(`INSERT INTO premium_trials (user_id, days, started_at, ends_at) VALUES ($1,$2,$3,$4)`, [uid, days, now, ends]);
          // Bentrok PK = email/nomor sudah pernah coba (permintaan paralel dua akun) → 409 lewat penanganan 23505 di bawah.
          for (const h of identityHashes(u)) await tx.query(`INSERT INTO premium_trial_identities (identity_hash) VALUES ($1)`, [h]);
          await setMember(tx, uid, { type: 'INDIVIDUAL', until: ends, paidUntil: null, source: 'TRIAL', touchSince: true }, 'TRIAL');
          await audit(tx, { actorId: uid, action: 'premium.trial.start', entity: 'user', entityId: uid, data: { days, ends_at: ends.toISOString() } });
          return { member_type: 'INDIVIDUAL', member_until: ends.toISOString(), trial: { days, started_at: now.toISOString(), ends_at: ends.toISOString() } };
        })
        .catch((e) => {
          if (e?.code === '23505') throw conflict('Masa coba sudah pernah dipakai', { code: 'TRIAL_UNAVAILABLE' });
          throw e;
        });
      reply.status(201);
      return out;
    });

    // ---- Verifikasi pelajar ----
    s.get('/v1/premium/student', async (req) => ({ ...(await studentState(db, req.user!.sub)), verify_months: num(PREMIUM_SETTING.studentMonths) }));

    s.post('/v1/premium/student', async (req, reply) => {
      const uid = req.user!.sub;
      const b = z
        .object({
          institution: z.string().trim().min(3, 'Nama sekolah/kampus minimal 3 karakter').max(120),
          document: z.object({
            content_type: z.enum(DOC_TYPES, { message: 'Bukti harus JPG, PNG, atau PDF' }),
            data_base64: z.string().min(16).max(Math.ceil((STUDENT_DOC_MAX_BYTES * 4) / 3) + 128),
          }),
        })
        .parse(req.body);
      const buf = Buffer.from(b.document.data_base64.replace(/^data:[^,]+,/, ''), 'base64');
      if (!buf.length) throw badRequest('Bukti kartu pelajar/KTM kosong');
      if (buf.length > STUDENT_DOC_MAX_BYTES) throw unprocessable('Ukuran bukti melebihi 2 MB');
      const sniffed = sniffDocument(buf);
      if (!sniffed || sniffed !== b.document.content_type) throw unprocessable('Isi berkas tidak sesuai jenisnya (harus JPG, PNG, atau PDF asli)');
      const r = await db
        .tx(async (tx) => {
          const u = await lockUser(tx, uid);
          if (!u || u.deleted_at) throw notFound('Pengguna');
          const id = uuidv7();
          const row = (
            await tx.query(
              `INSERT INTO student_verifications (id, user_id, institution, document_enc, document_type, document_size, document_sha256)
               VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, status, institution, created_at`,
              [id, uid, b.institution, encryptField(buf.toString('base64')), sniffed, buf.length, createHash('sha256').update(buf).digest('hex')],
            )
          ).rows[0];
          await audit(tx, { actorId: uid, action: 'premium.student.submit', entity: 'student_verification', entityId: id, data: { size: buf.length, type: sniffed } });
          return row;
        })
        .catch((e) => {
          if (e?.code === '23505') throw conflict('Pengajuan verifikasi pelajar masih menunggu tinjauan');
          throw e;
        });
      reply.status(201);
      return { ...(await studentState(db, uid)), id: r.id };
    });

    s.delete('/v1/premium/student', async (req) => {
      const r = await db.query(
        `UPDATE student_verifications SET status = 'CANCELLED', document_enc = NULL, document_purged_at = now(), decided_at = now()
          WHERE user_id = $1 AND status = 'PENDING' RETURNING id`,
        [req.user!.sub],
      );
      if (!r.length) throw notFound('Pengajuan verifikasi pelajar');
      return studentState(db, req.user!.sub);
    });

    // ---- Duo ----
    s.get('/v1/premium/duo', async (req) => {
      const u = (await rows(db, `SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL`, [req.user!.sub]))[0];
      if (!u) throw notFound('Pengguna');
      return duoState(db, u);
    });

    s.post('/v1/premium/duo/invite', async (req, reply) => {
      const uid = req.user!.sub;
      const b = z.object({ email: z.string().trim().toLowerCase().max(200).pipe(z.email('Email tidak valid')) }).parse(req.body);
      const res = await db.tx(async (tx) => {
        const u = await lockUser(tx, uid);
        if (!u || u.deleted_at) throw notFound('Pengguna');
        if (!(u.member_type === 'DUO' && u.member_source !== 'DUO' && isActive(u))) throw conflict('Undangan Duo hanya untuk pemilik paket Duo yang aktif', { code: 'DUO_OWNER_REQUIRED' });
        if (u.email && String(u.email).toLowerCase() === b.email) throw badRequest('Tidak dapat mengundang email sendiri');
        if ((await rows(tx, `SELECT 1 FROM duo_invites WHERE owner_id = $1 AND status = 'ACCEPTED'`, [uid])).length) throw conflict('Duo Anda sudah berisi 2 akun — cabut anggota terlebih dahulu');
        const today = (await rows(tx, `SELECT count(*)::int AS n FROM duo_invites WHERE owner_id = $1 AND created_at > now() - interval '24 hours'`, [uid]))[0].n;
        if (today >= 5) throw new HttpError(429, 'Too Many Requests', 'Batas 5 undangan Duo per 24 jam tercapai. Coba lagi nanti.');
        await tx.query(`UPDATE duo_invites SET status = 'CANCELLED', ended_at = now(), end_reason = 'Diganti undangan baru' WHERE owner_id = $1 AND status = 'PENDING'`, [uid]);
        const invitee = (await rows(tx, `SELECT id FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`, [b.email]))[0];
        const id = uuidv7();
        const expires = new Date(Date.now() + DUO_INVITE_DAYS * DAY);
        await tx.query(`INSERT INTO duo_invites (id, owner_id, email, expires_at) VALUES ($1,$2,$3,$4)`, [id, uid, b.email, expires]);
        await publish(tx, 'iam.premium.duo_invited', uid, { inviteId: id, ownerId: uid, ownerName: u.display_name, inviteeUserId: invitee?.id ?? null, expiresAt: expires.toISOString() });
        await audit(tx, { actorId: uid, action: 'premium.duo.invite', entity: 'duo_invite', entityId: id, data: { registered: !!invitee } });
        return { id, ownerName: u.display_name as string, registered: !!invitee, expires };
      });
      // Email belum terdaftar: kirim undangan langsung (di luar transaksi; gagal kirim tidak membatalkan undangan).
      if (!res.registered) {
        const m = brandedEmail({
          heading: `${res.ownerName} mengajak Anda ke RAVE Premium Duo`,
          lines: ['Dengarkan tanpa iklan, kualitas tinggi, dan unduh untuk offline — gratis sebagai anggota Duo.', `Daftar/masuk ke RAVE dengan email ini lalu terima undangan sebelum ${res.expires.toLocaleDateString('id-ID')}.`],
          cta: { label: 'Terima undangan', url: `${publicWebUrl()}/premium?duo=${res.id}` },
        });
        void sendEmail({ to: b.email, subject: 'Undangan RAVE Premium Duo', ...m, tag: 'premium-duo' }).catch((e) => req.log.warn({ err: (e as Error).message }, 'email undangan Duo gagal'));
      }
      reply.status(201);
      const u = (await rows(db, `SELECT * FROM users WHERE id = $1`, [uid]))[0];
      return duoState(db, u);
    });

    s.delete('/v1/premium/duo/invite', async (req) => {
      const r = await db.query(`UPDATE duo_invites SET status = 'CANCELLED', ended_at = now(), end_reason = 'Dibatalkan pemilik' WHERE owner_id = $1 AND status = 'PENDING' RETURNING id`, [req.user!.sub]);
      if (!r.length) throw notFound('Undangan Duo');
      return duoState(db, (await rows(db, `SELECT * FROM users WHERE id = $1`, [req.user!.sub]))[0]);
    });

    s.post('/v1/premium/duo/invites/:id/accept', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Undangan Duo');
      const uid = req.user!.sub;
      const inv0 = await db.one(`SELECT owner_id FROM duo_invites WHERE id = $1`, [id]);
      if (!inv0) throw notFound('Undangan Duo');
      await db.tx(async (tx) => {
        // Urutan kunci: pemilik → anggota (sama dengan sinkronisasi Duo dari pembayaran pemilik).
        const owner = await lockUser(tx, inv0.owner_id);
        const me = await lockUser(tx, uid);
        const inv = (await tx.query(`SELECT * FROM duo_invites WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!me || me.deleted_at) throw notFound('Pengguna');
        if (!inv || inv.status !== 'PENDING') throw conflict('Undangan sudah tidak berlaku');
        if (!me.email || String(me.email).toLowerCase() !== inv.email) throw forbidden('Undangan ini untuk email lain');
        if (new Date(inv.expires_at).getTime() <= Date.now()) throw conflict('Undangan sudah kedaluwarsa — minta pemilik Duo mengundang ulang');
        if (owner && me.id === owner.id) throw badRequest('Tidak dapat menerima undangan sendiri');
        if (!(owner && !owner.deleted_at && owner.member_type === 'DUO' && owner.member_source !== 'DUO' && isActive(owner))) throw conflict('Paket Duo pengundang sudah tidak aktif');
        if ((await rows(tx, `SELECT 1 FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED'`, [uid])).length) throw conflict('Akun Anda sudah tergabung di Duo lain');
        if ((await rows(tx, `SELECT 1 FROM duo_invites WHERE owner_id = $1 AND status IN ('PENDING','ACCEPTED')`, [uid])).length) throw conflict('Anda pemilik Duo — akun hanya boleh berada di satu Duo');
        if (isActive(me) && me.member_source !== 'TRIAL') throw conflict('Akun Anda masih Premium — hentikan perpanjangan dan tunggu periode berakhir, lalu terima undangan', { code: 'ALREADY_PREMIUM' });
        await tx.query(`UPDATE duo_invites SET status = 'ACCEPTED', member_id = $2, accepted_at = now() WHERE id = $1`, [id, uid]);
        await setMember(tx, uid, { type: 'DUO', until: owner.member_until, paidUntil: owner.member_paid_until, source: 'DUO', touchSince: true }, 'DUO_JOINED');
        await publish(tx, 'iam.premium.duo_changed', owner.id, { inviteId: id, ownerId: owner.id, memberId: uid, status: 'ACCEPTED', memberName: me.display_name });
        await audit(tx, { actorId: uid, action: 'premium.duo.accept', entity: 'duo_invite', entityId: id });
      });
      return duoState(db, (await rows(db, `SELECT * FROM users WHERE id = $1`, [uid]))[0]);
    });

    s.post('/v1/premium/duo/invites/:id/decline', async (req) => {
      const { id } = req.params as { id: string };
      if (!isUuid(id)) throw notFound('Undangan Duo');
      const uid = req.user!.sub;
      await db.tx(async (tx) => {
        const me = (await tx.query(`SELECT email FROM users WHERE id = $1`, [uid])).rows[0];
        const inv = (await tx.query(`SELECT * FROM duo_invites WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!inv) throw notFound('Undangan Duo');
        if (!me?.email || String(me.email).toLowerCase() !== inv.email) throw forbidden('Undangan ini untuk email lain');
        if (inv.status !== 'PENDING') throw conflict('Undangan sudah tidak berlaku');
        await tx.query(`UPDATE duo_invites SET status = 'DECLINED', ended_at = now(), end_reason = 'Ditolak penerima' WHERE id = $1`, [id]);
        await publish(tx, 'iam.premium.duo_changed', inv.owner_id, { inviteId: id, ownerId: inv.owner_id, memberId: null, status: 'DECLINED', memberName: null });
      });
      return duoState(db, (await rows(db, `SELECT * FROM users WHERE id = $1`, [uid]))[0]);
    });

    // Pemilik mencabut anggota.
    s.delete('/v1/premium/duo/member', async (req) => {
      const uid = req.user!.sub;
      await db.tx(async (tx) => {
        await lockUser(tx, uid);
        const link = (await tx.query(`SELECT * FROM duo_invites WHERE owner_id = $1 AND status = 'ACCEPTED' FOR UPDATE`, [uid])).rows[0];
        if (!link) throw notFound('Anggota Duo');
        await endDuo(tx, link, 'REVOKED', 'Dicabut pemilik');
        await audit(tx, { actorId: uid, action: 'premium.duo.revoke', entity: 'duo_invite', entityId: link.id });
      });
      return duoState(db, (await rows(db, `SELECT * FROM users WHERE id = $1`, [uid]))[0]);
    });

    // Anggota keluar dari Duo.
    s.post('/v1/premium/duo/leave', async (req) => {
      const uid = req.user!.sub;
      const link0 = await db.one(`SELECT owner_id FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED'`, [uid]);
      if (!link0) throw notFound('Keanggotaan Duo');
      await db.tx(async (tx) => {
        await lockUser(tx, link0.owner_id);
        const link = (await tx.query(`SELECT * FROM duo_invites WHERE member_id = $1 AND status = 'ACCEPTED' FOR UPDATE`, [uid])).rows[0];
        if (!link) throw notFound('Keanggotaan Duo');
        await endDuo(tx, link, 'LEFT', 'Anggota keluar');
        await audit(tx, { actorId: uid, action: 'premium.duo.leave', entity: 'duo_invite', entityId: link.id });
      });
      return duoState(db, (await rows(db, `SELECT * FROM users WHERE id = $1`, [uid]))[0]);
    });
  });

  // ---- Back office: verifikasi pelajar (izin membership.verify) ----
  app.get('/v1/admin/premium/student-verifications', { preHandler: [requireAuth, requirePermission('membership.verify')] }, async (req) => {
    const q = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'REVOKED', 'ALL']).default('PENDING') }).parse(req.query ?? {});
    const r = await db.query(
      `SELECT v.id, v.user_id, v.status, v.institution, v.document_type, v.document_size, (v.document_enc IS NOT NULL) AS has_document,
              v.reason, v.valid_until, v.decided_by, v.decided_at, v.created_at, u.display_name, u.email
         FROM student_verifications v JOIN users u ON u.id = v.user_id
        WHERE ($1 = 'ALL' OR v.status = $1) AND u.deleted_at IS NULL
        ORDER BY v.status = 'PENDING' DESC, v.created_at ${q.status === 'PENDING' ? 'ASC' : 'DESC'} LIMIT 300`,
      [q.status],
    );
    return { data: r };
  });

  // Bukti hanya dibuka admin berizin, setiap pembukaan tercatat di audit log; tidak di-cache.
  app.get('/v1/admin/premium/student-verifications/:id/document', { preHandler: [requireAuth, requirePermission('membership.verify')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Pengajuan verifikasi pelajar');
    const v = await db.one(`SELECT id, user_id, document_enc, document_type FROM student_verifications WHERE id = $1`, [id]);
    if (!v) throw notFound('Pengajuan verifikasi pelajar');
    if (!v.document_enc) throw new HttpError(410, 'Gone', 'Bukti sudah dihapus (pengajuan sudah diputuskan/dibatalkan)');
    await audit(db, { actorId: req.user!.sub, action: 'premium.student.document.view', entity: 'student_verification', entityId: id, data: { userId: v.user_id }, ip: req.ip });
    const buf = Buffer.from(decryptField(v.document_enc), 'base64');
    reply
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `inline; filename="bukti-pelajar-${id.slice(0, 8)}.${DOC_EXT[v.document_type as keyof typeof DOC_EXT] ?? 'bin'}"`)
      .type(v.document_type);
    return reply.send(buf);
  });

  app.post('/v1/admin/premium/student-verifications/:id/decision', { preHandler: [requireAuth, requirePermission('membership.verify')] }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Pengajuan verifikasi pelajar');
    const b = z.object({ approve: z.boolean(), reason: z.string().trim().max(500).optional().nullable() }).parse(req.body);
    const reason = (b.reason ?? '').trim() || null;
    if (!b.approve && (reason ?? '').length < 5) throw badRequest('Alasan penolakan wajib diisi (min. 5 karakter)');
    return db.tx(async (tx) => {
      const v = (await tx.query(`SELECT * FROM student_verifications WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!v) throw notFound('Pengajuan verifikasi pelajar');
      if (v.status !== 'PENDING') throw conflict('Pengajuan sudah diputuskan');
      if (v.user_id === req.user!.sub) throw forbidden('Anda tidak dapat memutuskan pengajuan milik sendiri');
      const validUntil = b.approve ? studentValidUntil(new Date(), num(PREMIUM_SETTING.studentMonths)) : null;
      const status = b.approve ? 'APPROVED' : 'REJECTED';
      // Data minimum: bukti dihapus begitu diputuskan.
      const up = (
        await tx.query(
          `UPDATE student_verifications SET status = $2, reason = $3, valid_until = $4, decided_by = $5, decided_at = now(), document_enc = NULL, document_purged_at = now()
            WHERE id = $1 AND status = 'PENDING' RETURNING id, user_id, status, institution, reason, valid_until, decided_at`,
          [id, status, reason, validUntil, req.user!.sub],
        )
      ).rows[0];
      await publish(tx, 'iam.premium.student_decided', v.user_id, { verificationId: id, userId: v.user_id, outcome: status, reason, validUntil: validUntil?.toISOString() ?? null });
      await audit(tx, { actorId: req.user!.sub, action: `premium.student.${status.toLowerCase()}`, entity: 'student_verification', entityId: id, data: { userId: v.user_id, reason, valid_until: validUntil?.toISOString() ?? null } });
      return up;
    });
  });

  // Cabut verifikasi pelajar yang masih berlaku (mis. bukti terbukti palsu). Paket Pelajar berjalan tetap sampai akhir
  // periode; perpanjangan Pelajar berikutnya ditahan sampai verifikasi ulang.
  app.post('/v1/admin/premium/student-verifications/users/:id/revoke', { preHandler: [requireAuth, requirePermission('membership.verify')] }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound('Pengguna');
    const b = z.object({ reason: z.string().trim().min(5, 'Alasan minimal 5 karakter').max(500) }).parse(req.body);
    return db.tx(async (tx) => {
      const r = await tx.query(`UPDATE student_verifications SET status = 'REVOKED', reason = $2, decided_by = $3, decided_at = now() WHERE user_id = $1 AND status = 'APPROVED' AND valid_until > now() RETURNING id`, [id, b.reason, req.user!.sub]);
      if (!r.rowCount) throw conflict('Tidak ada verifikasi pelajar yang berlaku');
      await audit(tx, { actorId: req.user!.sub, action: 'premium.student.revoke', entity: 'user', entityId: id, data: { reason: b.reason } });
      return studentState(tx, id);
    });
  });
}

/** Penghapusan akun: bukti pelajar dihapus, Duo diakhiri (sebagai pemilik maupun anggota). Dipanggil di transaksi hapus akun. */
export async function premiumOnAccountDeleted(tx: Client, userId: string) {
  await tx.query(
    `UPDATE student_verifications SET status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END, document_enc = NULL,
            document_purged_at = coalesce(document_purged_at, now()), institution = '(dihapus)' WHERE user_id = $1`,
    [userId],
  );
  await tx.query(`UPDATE duo_invites SET status = 'CANCELLED', ended_at = now(), end_reason = 'Akun dihapus' WHERE owner_id = $1 AND status = 'PENDING'`, [userId]);
  await afterManualMemberChange(tx, userId);
}

/** Pembersihan berkala: undangan Duo kedaluwarsa, pengajuan pelajar terbengkalai (bukti dihapus). Idempoten. */
export const premiumHousekeepingJob: Job = {
  name: 'premium-housekeeping',
  everyMs: 15 * 60_000,
  async run({ db }) {
    await db.query(`UPDATE duo_invites SET status = 'EXPIRED', ended_at = now(), end_reason = 'Kedaluwarsa' WHERE status = 'PENDING' AND expires_at <= now()`);
    await db.query(
      `UPDATE student_verifications SET status = 'CANCELLED', reason = 'Tidak ditinjau dalam ${STUDENT_PENDING_TTL_DAYS} hari — silakan ajukan ulang', document_enc = NULL, document_purged_at = now(), decided_at = now()
        WHERE status = 'PENDING' AND created_at < now() - make_interval(days => $1)`,
      [STUDENT_PENDING_TTL_DAYS],
    );
  },
};
