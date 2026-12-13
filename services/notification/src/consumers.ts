import { brandedEmail, callService, publicWebUrl, sendEmail, type Client, type Consumers, type ServiceContext } from '@rave/service-kit';
import type { DomainEvents } from '@rave/domain';
import { artistRecipients, notifyFollowers, notifyUsers, orgRecipients, type NewNotification } from './notify.js';
import { type TemplateKey } from './templates.js';

export function consumers(ctx: ServiceContext): Consumers {
  const log = ctx.log;
  return {
    // ---- Read model ----
    'iam.org.created': async (e, tx) => {
      const p = e.payload;
      if (!p.ownerUserId) return; // org belum diklaim
      await tx.query(
        `INSERT INTO org_members (org_id, user_id, org_type, artist_id) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, user_id) DO UPDATE SET artist_id = EXCLUDED.artist_id`,
        [p.orgId, p.ownerUserId, p.type, p.artistId ?? null],
      );
    },
    'iam.org.member_removed': async (e, tx) => {
      await tx.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [e.payload.orgId, e.payload.userId]);
    },
    'iam.org.member_added': async (e, tx) => {
      const p = e.payload;
      await tx.query(
        `INSERT INTO org_members (org_id, user_id, org_type, artist_id) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, user_id) DO UPDATE SET artist_id = EXCLUDED.artist_id`,
        [p.orgId, p.userId, p.type, p.artistId ?? null],
      );
    },
    'iam.user.onboarded': async (e, tx) => {
      await tx.query(`INSERT INTO user_cities (user_id, city) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET city = EXCLUDED.city`, [
        e.payload.userId,
        e.payload.city,
      ]);
      for (const a of e.payload.artistIds) {
        await tx.query(`INSERT INTO artist_followers VALUES ($1,$2) ON CONFLICT DO NOTHING`, [a, e.payload.userId]);
      }
    },
    'iam.user.registered': async (e, tx) => {
      await notifyUsers(tx, [e.payload.userId], e.id, { category: 'system', template: 'user.welcome', params: {}, link: '/app' });
    },
    'library.artist.followed': async (e, tx) => {
      await tx.query(`INSERT INTO artist_followers VALUES ($1,$2) ON CONFLICT DO NOTHING`, [e.payload.artistId, e.payload.userId]);
    },
    // Unfollow → berhenti menerima "Rilis baru" / "Sedang LIVE" dari artis ini.
    'library.artist.unfollowed': async (e, tx) => {
      await tx.query(`DELETE FROM artist_followers WHERE artist_id = $1 AND user_id = $2`, [e.payload.artistId, e.payload.userId]);
    },

    // ---- Booking (B2B) ----
    'booking.inquiry.created': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, {
        category: 'booking',
        template: 'booking.inquiry',
        params: { city: p.city, eventDate: p.eventDate, budget: p.budget },
        link: `/studio/bookings/${p.bookingId}`,
      });
    },
    'booking.offer.sent': async (e, tx) => {
      const p = e.payload;
      const to = p.byParty === 'promotor' ? await artistRecipients(tx, p.artistId) : await orgRecipients(tx, p.promotorOrgId);
      await notifyUsers(tx, to, e.id, {
        category: 'booking',
        template: 'booking.offer',
        params: { byParty: p.byParty, fee: p.fee },
        link: p.byParty === 'promotor' ? `/studio/bookings/${p.bookingId}` : `/promotor/bookings/${p.bookingId}`,
      });
    },
    'booking.contract.sign_requested': async (e, tx) => {
      const p = e.payload;
      const to = p.nextParty === 'promotor' ? await orgRecipients(tx, p.promotorOrgId) : await artistRecipients(tx, p.artistId);
      const link = p.nextParty === 'promotor' ? `/promotor/bookings/${p.bookingId}` : `/studio/bookings/${p.bookingId}`;
      await notifyUsers(tx, to, e.id, {
        category: 'booking',
        template: 'booking.sign_requested',
        params: { signedBy: p.signedBy, eventName: p.eventName ?? null },
        link,
      });
    },
    'booking.status.changed': async (e, tx) => {
      const p = e.payload;
      const artistSide = await artistRecipients(tx, p.artistId);
      const promotorSide = await orgRecipients(tx, p.promotorOrgId);
      const msg = { category: 'booking' as const, template: 'booking.status' as const, params: { to: p.to, eventDate: p.eventDate } };
      await notifyUsers(tx, artistSide, e.id, { ...msg, link: `/studio/bookings/${p.bookingId}` });
      await notifyUsers(tx, promotorSide, e.id, { ...msg, link: `/promotor/bookings/${p.bookingId}` });
    },

    // ---- Finance ----
    'finance.payment.succeeded': async (e, tx) => {
      const p = e.payload;
      if (p.purpose === 'TICKET_ORDER') return; // konfirmasi tiket dikirim dari ticketing.order.paid
      await notifyUsers(tx, [p.payerUserId], e.id, { category: 'payment', template: 'payment.received', params: { amount: p.amount }, link: '/promotor/invoices' });
    },
    'finance.payment.failed': async (e, tx) => {
      const p = e.payload;
      if (!p.payerUserId) return; // event lama tanpa payer
      const ticket = p.purpose === 'TICKET_ORDER';
      await notifyUsers(tx, [p.payerUserId], e.id, {
        category: 'payment',
        template: 'payment.failed',
        params: { amount: p.amount ?? null, ticket },
        link: ticket ? '/app/tickets' : '/promotor/invoices',
      });
    },
    'finance.escrow.refunded': async (e, tx) => {
      const p = e.payload;
      if (!p.amount) return;
      const to = p.promotorOrgId ? await orgRecipients(tx, p.promotorOrgId) : [];
      if (!to.length && p.promotorUserId) to.push(p.promotorUserId);
      await notifyUsers(tx, to, e.id, { category: 'payment', template: 'escrow.refunded', params: { amount: p.amount }, link: '/promotor/invoices' });
    },
    // ---- Royalti streaming (BRD §7.5) ----
    'finance.royalty.statement_issued': async (e, tx) => {
      const p = e.payload;
      const to = p.partyType === 'org' ? await orgRecipients(tx, p.partyId) : [p.partyId];
      if (!to.length) return;
      await notifyUsers(tx, to, e.id, {
        category: 'payment',
        template: 'royalty.statement',
        params: { period: p.period, payable: p.payable, gross: p.gross },
        link: p.partyType === 'org' ? '/studio/royalty' : '/settings',
      });
    },
    // Royalti lagu ditahan (sekali per org per periode; idempoten per event id lewat notifyUsers).
    'finance.royalty.held': async (e, tx) => {
      const p = e.payload;
      const to = await orgRecipients(tx, p.orgId);
      if (!to.length) return;
      await notifyUsers(tx, to, e.id, royaltyHeldMessage(p));
    },
    'finance.royalty.reserve_released': async (e, tx) => {
      const p = e.payload;
      const to = p.partyType === 'org' ? await orgRecipients(tx, p.partyId) : [p.partyId];
      if (!to.length) return;
      await notifyUsers(tx, to, e.id, {
        category: 'payment',
        template: 'royalty.reserve_released',
        params: { payable: p.payable, period: p.period },
        link: p.partyType === 'org' ? '/studio/royalty' : '/settings',
      });
    },
    // ---- RAVE Pro (langganan organisasi) ----
    'finance.pro.changed': async (e, tx) => {
      const p = e.payload;
      const members = await orgRecipients(tx, p.orgId);
      if (!members.length) return;
      if (p.reason === 'PLAN_SCHEDULED') return; // tanpa notifikasi
      const link = await proLink(tx, p.orgId);
      await notifyUsers(tx, members, e.id, {
        category: 'payment',
        template: `pro.${p.reason}` as TemplateKey,
        params: { plan: p.plan ?? null, periodEnd: p.periodEnd ?? null, graceUntil: p.graceUntil ?? null },
        link,
      });
    },
    'finance.pro.renewal_due': async (e, tx) => {
      const p = e.payload;
      const members = await orgRecipients(tx, p.orgId);
      if (!members.length) return;
      await notifyUsers(tx, members, e.id, {
        category: 'payment',
        template: 'pro.renewal_due',
        params: { plan: p.plan, amount: p.amount, periodEnd: p.periodEnd, dueAt: p.dueAt },
        link: await proLink(tx, p.orgId),
      });
    },
    // ---- RAVE Premium (langganan konsumen) ----
    // Masa member berubah karena langganan/masa coba/tenggang/Duo (bukan ADMIN/EXPIRED: perilaku lama tanpa notifikasi).
    'iam.user.member_changed': async (e, tx) => {
      const p = e.payload;
      const category = { SUBSCRIPTION: 'payment', GRACE: 'payment', TRIAL: 'system', ENDED: 'system', DUO_JOINED: 'system', DUO_ENDED: 'system' } as const;
      const reason = p.reason as keyof typeof category | null | undefined;
      if (!reason || !(reason in category)) return;
      await notifyUsers(tx, [p.userId], e.id, {
        category: category[reason],
        template: `premium.${reason}` as TemplateKey,
        params: { memberType: p.memberType, memberUntil: p.memberUntil ?? null },
        link: '/premium',
      });
    },
    'finance.premium.renewal_due': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, {
        category: 'payment',
        template: 'premium.renewal_due',
        params: { plan: p.plan, amount: p.amount, cycle: p.cycle, periodEnd: p.periodEnd, dueAt: p.dueAt },
        link: '/premium',
      });
    },
    'finance.premium.renewal_held': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, { category: 'payment', template: 'premium.renewal_held', params: { periodEnd: p.periodEnd }, link: '/premium' });
    },
    'iam.premium.duo_invited': async (e, tx) => {
      const p = e.payload;
      if (!p.inviteeUserId) return; // email belum terdaftar: undangan dikirim iam lewat email
      await notifyUsers(tx, [p.inviteeUserId], e.id, {
        category: 'system',
        template: 'premium.duo_invited',
        params: { ownerName: p.ownerName, expiresAt: p.expiresAt },
        link: `/premium?duo=${p.inviteId}`,
      });
    },
    'iam.premium.duo_changed': async (e, tx) => {
      const p = e.payload;
      if (p.status !== 'ACCEPTED' && p.status !== 'DECLINED' && p.status !== 'LEFT') return;
      await notifyUsers(tx, [p.ownerId], e.id, { category: 'system', template: `premium.duo.${p.status}`, params: { memberName: p.memberName ?? null }, link: '/premium' });
    },
    'iam.premium.student_decided': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, {
        category: 'system',
        template: p.outcome === 'APPROVED' ? 'premium.student.APPROVED' : 'premium.student.REJECTED',
        params: { validUntil: p.validUntil ?? null, reason: p.reason ?? null },
        link: '/premium',
      });
    },
    'finance.payout.completed': async (e, tx) => {
      const p = e.payload;
      const members = await orgRecipients(tx, p.partyId);
      await notifyUsers(tx, members.length ? members : [p.partyId], e.id, { category: 'payment', template: 'payout.completed', params: { amount: p.amount }, link: '/studio/finance' });
    },
    'finance.payout.rejected': async (e, tx) => {
      const p = e.payload;
      const members = await orgRecipients(tx, p.partyId);
      await notifyUsers(tx, members.length ? members : [p.partyId], e.id, {
        category: 'payment',
        template: 'payout.rejected',
        params: { amount: p.amount, reason: p.reason },
        link: '/studio/finance',
      });
    },
    'catalog.release.cover_curated': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, {
        category: 'release',
        template: p.action === 'replaced' ? 'release.cover_replaced' : 'release.cover_requested',
        params: { title: p.title, reason: p.reason },
        link: '/studio/releases',
      });
    },
    'catalog.release.cover_reviewed': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, {
        category: 'release',
        template: p.approved ? 'release.cover_approved' : 'release.cover_rejected',
        params: { title: p.title, reason: p.reason ?? null },
        link: '/studio/releases',
      });
    },
    'catalog.release.changes_reviewed': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, {
        category: 'release',
        template: p.approved ? 'release.changes_approved' : 'release.changes_rejected',
        params: { title: p.title, reason: p.reason ?? null },
        link: `/studio/releases/${p.releaseId}`,
      });
    },
    'catalog.artist.name_reviewed': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, {
        category: 'release',
        template: p.approved ? 'artist.name_approved' : 'artist.name_rejected',
        params: { name: p.name, pendingName: p.pendingName ?? null, reason: p.reason ?? null },
        link: '/studio/profile',
      });
    },
    'catalog.split.invited': async (e) => {
      const p = e.payload;
      const url = `${publicWebUrl()}/studio`;
      const m = brandedEmail({
        heading: 'Persetujuan pembagian hak lagu',
        lines: [
          `${p.invitedBy} mencantumkan Anda sebagai pemegang hak ${p.type === 'MASTER' ? 'master' : 'publishing'} sebesar ${p.pct}% untuk lagu "${p.trackTitle}" (${p.artistName}).`,
          'Masuk ke RAVE dengan email ini, lalu setujui atau hubungi artis bila angkanya tidak sesuai. Rilis tidak dapat tayang sebelum semua pihak menyetujui.',
        ],
        cta: { label: 'Tinjau di RAVE', url },
      });
      await sendEmail({ to: p.email, subject: `Persetujuan split "${p.trackTitle}"`, ...m, tag: 'split-invite' }).catch((err: unknown) =>
        log.warn({ split: p.splitId, err: (err as Error).message }, 'undangan split gagal dikirim'),
      );
    },
    'iam.kyc.verified': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, { category: 'system', template: 'kyc.verified', params: { level: p.level } });
    },
    'iam.verification.decided': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, {
        category: 'system',
        template: p.outcome === 'APPROVED' ? 'verification.APPROVED' : p.outcome === 'REJECTED' ? 'verification.REJECTED' : 'verification.REVOKED',
        params: { reason: p.reason ?? null },
        link: '/app/settings#set-verify',
      });
    },
    'finance.escrow.released': async (e, tx) => {
      for (const l of e.payload.lines) {
        // partyId = org/user penerima; kirim ke anggota org bila ada, atau langsung ke user
        const members = await orgRecipients(tx, l.partyId);
        await notifyUsers(tx, members.length ? members : [l.partyId], e.id, { category: 'payment', template: 'escrow.released', params: { amount: l.amount }, link: '/studio/finance' });
      }
    },

    // dispute.opened tidak perlu consumer: status DISPUTED sudah dikabarkan lewat booking.status.changed.
    'booking.dispute.resolved': async (e, tx) => {
      const p = e.payload;
      const msg = { category: 'booking' as const, template: 'dispute.resolved' as const, params: { outcome: p.outcome } };
      if (p.artistId) await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, { ...msg, link: `/studio/bookings/${p.bookingId}` });
      await notifyUsers(tx, await orgRecipients(tx, p.promotorOrgId), e.id, { ...msg, link: `/promotor/bookings/${p.bookingId}` });
    },

    // Sengketa melewati tenggat → para pihak diberi tahu bahwa mediator RAVE menanganinya & dana aman ditahan (tanpa refund/pencairan otomatis).
    // Admin pemegang izin `dispute.resolve` dibaca terkini dari IAM (#79); teks dirender per bahasa pembaca (#69). IAM gagal → consumer
    // diulang; notifikasi dedupe per (user, event) sehingga para pihak tidak menerima dua kali.
    'booking.dispute.escalated': async (e, tx) => {
      const p = e.payload;
      const admins = (await callService<{ data: { user_id: string }[] }>('notification', 'iam', '/internal/admins?permission=dispute.resolve')).data;
      const params = { eventName: p.eventName ?? null, ageDays: p.ageDays };
      await notifyUsers(tx, admins.map((a) => a.user_id), e.id, { category: 'booking', template: 'dispute.escalated_admin', params, link: '/admin/disputes' });
      const msg = { category: 'booking' as const, template: 'dispute.escalated' as const, params };
      if (p.artistId) await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, { ...msg, link: `/studio/bookings/${p.bookingId}` });
      await notifyUsers(tx, await orgRecipients(tx, p.promotorOrgId), e.id, { ...msg, link: `/promotor/bookings/${p.bookingId}` });
    },

    // ---- Tiket & rilis ----
    'ticketing.order.paid': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, [p.userId], e.id, { category: 'payment', template: 'ticket.order_paid', params: { quantity: p.quantity, amount: p.amount }, link: '/app/tickets' });
    },
    'finance.refund.completed': async (e, tx) => {
      const p = e.payload;
      if (p.purpose === 'BOOKING_DP' || p.purpose === 'BOOKING_SETTLEMENT') {
        await notifyUsers(tx, [p.payerUserId], e.id, { category: 'payment', template: 'refund.booking', params: { amount: p.amount, reason: p.reason }, link: '/promotor/bookings' });
        return;
      }
      if (p.purpose === 'SUBSCRIPTION') {
        await notifyUsers(tx, [p.payerUserId], e.id, { category: 'payment', template: 'refund.subscription', params: { amount: p.amount, reason: p.reason } });
        return;
      }
      if (p.purpose !== 'TICKET_ORDER') return;
      await notifyUsers(tx, [p.payerUserId], e.id, { category: 'payment', template: 'refund.ticket', params: { reason: p.reason, amount: p.amount }, link: '/app/tickets' });
    },
    // #26: pemegang tiket diberi tahu saat event dibatalkan; refund penuh berjalan otomatis (konfirmasi dana lewat finance.refund.completed).
    'ticketing.event.cancelled': async (e, tx) => {
      const p = e.payload;
      if (!p.userIds?.length) return;
      await notifyUsers(tx, p.userIds, e.id, {
        category: 'event',
        template: 'event.cancelled',
        params: { title: p.title, refundSlaDays: p.refundSlaDays ?? null, reason: p.reason },
        link: '/app/tickets',
      });
    },
    'ticketing.event.rescheduled': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, p.userIds, e.id, {
        category: 'event',
        template: 'event.rescheduled',
        params: { title: p.title, startsAt: p.startsAt, venueName: p.venueName, city: p.city, optOutUntil: p.optOutUntil ?? null },
        link: '/app/tickets',
      });
    },
    'catalog.release.rejected': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, { category: 'release', template: 'release.rejected', params: { reason: p.reason }, link: `/studio/releases/${p.releaseId}` });
    },

    // ---- Event & rilis untuk fan (REQ-EVT-02) ----
    'ticketing.event.published': async (e, tx) => {
      const p = e.payload;
      await notifyFollowers(tx, { artistIds: p.artistIds, city: p.city }, e.id, { category: 'event', template: 'event.nearby', params: { title: p.title, city: p.city }, link: `/app/events/${p.eventId}` });
    },
    // B3b (#12): artis/manajemen diminta menyetujui; follower baru dinotifikasi setelah disetujui.
    'ticketing.event.artist_requested': async (e, tx) => {
      const p = e.payload;
      await notifyUsers(tx, await artistRecipients(tx, p.artistId), e.id, { category: 'event', template: 'event.lineup_request', params: { title: p.title, city: p.city }, link: '/studio/lineup-requests' });
    },
    'ticketing.event.artist_approved': async (e, tx) => {
      const p = e.payload;
      await notifyFollowers(tx, { artistIds: [p.artistId], city: p.city }, e.id, { category: 'event', template: 'event.nearby', params: { title: p.title, city: p.city }, link: `/app/events/${p.eventId}` });
    },
    'live.stream.started': async (e, tx) => {
      const p = e.payload;
      if (!p.artistId) return;
      await notifyFollowers(tx, { artistIds: [p.artistId] }, e.id, { category: 'event', template: 'live.started', params: { title: p.title }, link: `/app/live/${p.streamId}` });
    },
    'catalog.release.published': async (e, tx) => {
      const p = e.payload;
      await notifyFollowers(tx, { artistIds: [p.artistId] }, e.id, { category: 'release', template: 'release.published', params: { title: p.title }, link: `/app/album/${p.releaseId}` });
    },
  };
}

/** Halaman RAVE Pro sesuai produk org: Promotor Hub untuk promotor/venue, Artist Studio untuk artis/manajemen/label. */
async function proLink(tx: Client, orgId: string): Promise<string> {
  const r = await tx.query(`SELECT org_type FROM org_members WHERE org_id=$1 LIMIT 1`, [orgId]);
  return ['PROMOTOR', 'VENUE'].includes(r.rows[0]?.org_type) ? '/promotor/pro' : '/studio/pro';
}

/** Notifikasi royalti tertahan: alasan + contoh lagu; diarahkan ke halaman Royalti Studio (daftar lagu tertahan). */
export function royaltyHeldMessage(p: DomainEvents['finance.royalty.held']): NewNotification {
  return {
    category: 'payment',
    template: 'royalty.held',
    params: {
      period: p.period,
      count: p.count,
      total: p.total,
      sample: p.tracks.slice(0, 3).map((t) => t.title),
      reasons: [...new Set(p.tracks.map((t) => t.reason))],
    },
    link: '/studio/royalty',
  };
}
