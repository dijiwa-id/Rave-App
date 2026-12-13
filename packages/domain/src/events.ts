// Kontrak event domain yang dipublikasikan lewat outbox → event bus.
// Nama topik: <bounded-context>.<entity>.<past-tense>. Payload bersifat additive (jangan hapus field).

export interface DomainEvents {
  // IAM
  'iam.user.registered': { userId: string; email: string; displayName: string; city?: string | null };
  'iam.user.onboarded': { userId: string; city: string; genres: string[]; artistIds: string[] };
  'iam.org.created': { orgId: string; type: OrgType; name: string; ownerUserId: string | null; artistId?: string | null };
  'iam.org.member_added': { orgId: string; type: OrgType; userId: string; role: string; artistId?: string | null };
  'iam.kyc.verified': { userId: string; orgId?: string | null; level: 'INDIVIDUAL' | 'BUSINESS' };
  /** Keputusan verifikasi akun (badge Verified): disetujui, ditolak, atau dicabut admin. */
  'iam.verification.decided': { userId: string; outcome: 'APPROVED' | 'REJECTED' | 'REVOKED'; reason: string | null };
  /**
   * Jenis member berubah (Free/Individu/Pelajar/Duo). `reason` (aditif, P-7): `ADMIN` = diubah Super Admin
   * (`premium` = jenis berbayar); `EXPIRED` = masa `memberUntil` berakhir alami (job iam `member-expiry`, sekali per masa;
   * `memberType` tetap jenis terakhir, `premium: false`). Konsumen wajib menilai keaktifan dari `premium` + `memberUntil`;
   * event lama tanpa `reason` = `ADMIN`.
   */
  'iam.user.member_changed': {
    userId: string;
    memberType: 'FREE' | 'INDIVIDUAL' | 'STUDENT' | 'DUO';
    memberUntil: string | null;
    premium: boolean;
    /**
     * Aditif (Langganan Premium): `SUBSCRIPTION` = pembayaran langganan diterapkan; `TRIAL` = masa coba dimulai;
     * `GRACE` = masa tenggang (memberUntil = akhir tenggang); `ENDED` = langganan berakhir → FREE; `DUO_JOINED` /
     * `DUO_SYNC` / `DUO_ENDED` = anggota Duo bergabung / masanya mengikuti pemilik / keluar.
     */
    reason?: 'ADMIN' | 'EXPIRED' | 'SUBSCRIPTION' | 'TRIAL' | 'GRACE' | 'ENDED' | 'DUO_JOINED' | 'DUO_SYNC' | 'DUO_ENDED';
    /** Aditif: sumber masa member (users.member_source). */
    source?: 'ADMIN' | 'SUBSCRIPTION' | 'TRIAL' | 'DUO' | null;
    /** Aditif: akhir masa berbayar (tanpa tenggang) — dipakai finance untuk menjadwalkan perpanjangan. */
    paidUntil?: string | null;
    /** Aditif (reason SUBSCRIPTION): awal masa yang dibeli & pesanan finance yang diterapkan. */
    periodStart?: string | null;
    orderId?: string | null;
  };
  /** Undangan Duo dikirim pemilik paket Duo (inviteeUserId null = email belum terdaftar; email dikirim iam). */
  'iam.premium.duo_invited': { inviteId: string; ownerId: string; ownerName: string; inviteeUserId: string | null; expiresAt: string };
  /** Status Duo berubah (diterima / ditolak / dicabut pemilik / anggota keluar / berakhir karena paket pemilik). */
  'iam.premium.duo_changed': { inviteId: string; ownerId: string; memberId: string | null; status: 'ACCEPTED' | 'DECLINED' | 'REVOKED' | 'LEFT' | 'ENDED'; memberName?: string | null };
  /** Keputusan verifikasi pelajar Premium. */
  'iam.premium.student_decided': { verificationId: string; userId: string; outcome: 'APPROVED' | 'REJECTED'; reason: string | null; validUntil: string | null };
  'iam.waitlist.joined': { email: string; segment: string; city?: string | null };
  /** Perangkat unduhan offline dicabut (pemilik/admin) → playback mencabut semua lisensi perangkat itu (P-7). */
  'iam.device.revoked': { deviceId: string; userId: string; reason: 'USER' | 'ADMIN' };
  /** Akun ditangguhkan Super Admin → playback mencabut semua lisensi offline (P-7). Tidak dikirim saat penangguhan dicabut. */
  'iam.user.suspended': { userId: string };
  'iam.user.unsuspended': { userId: string };
  // Anggota org dihapus / perannya diubah: sesi anggota dicabut; read model org (notification) menghapus anggota.
  'iam.org.member_removed': { orgId: string; userId: string };
  /** Akun dihapus/dianonimkan (UU PDP; mandiri atau Super Admin) → playback mencabut semua lisensi offline (P-7). */
  'iam.user.deleted': { userId: string };

  // Catalog
  'catalog.release.submitted': { releaseId: string; artistId: string; title: string };
  'catalog.release.published': { releaseId: string; artistId: string; title: string; trackIds: string[] };
  'catalog.release.rejected': { releaseId: string; artistId: string; reason: string };
  // Ganti sampul rilis yang sudah tayang: diajukan artis → ditinjau QC.
  'catalog.release.cover_submitted': { releaseId: string; artistId: string; title: string };
  'catalog.release.cover_curated': { releaseId: string; artistId: string; title: string; action: 'replaced' | 'change_requested'; reason: string };
  'catalog.release.cover_reviewed': { releaseId: string; artistId: string; title: string; approved: boolean; reason: string | null };
  'catalog.release.changes_submitted': { releaseId: string; artistId: string; title: string };
  'catalog.release.changes_reviewed': { releaseId: string; artistId: string; title: string; approved: boolean; reason: string | null };
  // Undangan persetujuan split hak (REQ-STU-02): dikirim ke email pihak yang diundang.
  'catalog.split.invited': { splitId: string; trackId: string; trackTitle: string; artistName: string; email: string; type: 'MASTER' | 'PUBLISHING'; pct: number; invitedBy: string };
  /**
   * Konten tidak boleh lagi disimpan offline (P-7): rilis ditarik (TAKEN_DOWN), offline_allowed dimatikan, episode/acara
   * disembunyikan, tidak tayang lagi, atau dihapus → playback mencabut lisensi offline konten ini.
   */
  'catalog.offline.revoked': { contentKind: 'track' | 'episode'; contentIds: string[]; reason: 'TAKEN_DOWN' | 'OFFLINE_DISABLED' | 'UNPUBLISHED' | 'DELETED' };
  'catalog.artist.name_submitted': { artistId: string; currentName: string; pendingName: string };
  'catalog.artist.name_reviewed': { artistId: string; name: string; pendingName: string; approved: boolean; reason: string | null };
  'catalog.artist.upserted': { artistId: string; name: string; slug: string; city: string | null; genres: string[]; orgId: string | null; imageUrl: string | null };

  // Library
  'library.artist.followed': { userId: string; artistId: string };
  /** Hanya bila baris follow benar-benar dihapus (unfollow berulang tidak mengurangi dua kali). */
  'library.artist.unfollowed': { userId: string; artistId: string };
  'library.track.liked': { userId: string; trackId: string };

  // Playback & analytics
  /**
   * `at` = saat lagu didengar (online: saat qualified; offline: started_at dari perangkat). `source: 'offline'` = putar
   * dari unduhan (Premium, tanpa iklan) yang dilaporkan belakangan pada `receivedAt` (aditif; tanpa field = online).
   */
  'playback.stream.qualified': { userId: string; trackId: string; artistId: string; city: string | null; playedMs: number; at: string; source?: 'online' | 'offline'; receivedAt?: string };

  // Booking (off-air)
  'booking.inquiry.created': { bookingId: string; artistId: string; promotorOrgId: string; eventDate: string; city: string; budget: number };
  'booking.offer.sent': { bookingId: string; artistId: string; promotorOrgId: string; byParty: 'promotor' | 'management'; fee: number };
  'booking.status.changed': { bookingId: string; artistId: string; promotorOrgId: string; from: string; to: string; fee: number; eventDate: string };
  // Satu pihak sudah menandatangani; giliran pihak berikutnya (notifikasi agar kontrak tidak menggantung).
  'booking.contract.sign_requested': { bookingId: string; contractId: string; artistId: string; promotorOrgId: string; signedBy: string; nextParty: 'promotor' | 'management' | 'artist'; eventName?: string };
  'booking.contract.signed': {
    bookingId: string; contractId: string; fee: number; dpAmount: number; settlementAmount: number; serviceFee: number;
    promotorOrgId: string; artistId: string; managementOrgId: string | null;
    // aditif (finance butuh untuk invoice & otorisasi escrow)
    artistOrgId?: string | null; promotorUserId?: string; eventDate?: string; settlementDaysBefore?: number; eventName?: string;
  };
  // taxPct/commissionPct: dari kontrak yang ditandatangani (aditif; event lama tanpa nilai ini memakai tarif bawaan).
  'booking.completed': { bookingId: string; artistId: string; fee: number; splits: { partyId: string; pct: number }[]; payeeType: 'individual' | 'company'; taxPct?: number; commissionPct?: number };
  'booking.cancelled': {
    bookingId: string; party: 'promotor' | 'artist' | 'force_majeure'; daysBeforeEvent: number;
    // aditif: hasil computeCancellation (§7.3) agar finance mengeksekusi tanpa menghitung ulang
    toArtist?: number; refundToPromotor?: number; artistPenalty?: number; holdForReschedule?: boolean;
    artistId?: string; artistOrgId?: string | null; promotorOrgId?: string;
    // aditif: syarat kontrak agar dana yang hangus ke artis dipotong komisi & PPh dan dibagi sesuai split (audit B4/B6)
    taxPct?: number; commissionPct?: number; splits?: { partyId: string; pct: number }[];
  };
  'booking.dispute.opened': { bookingId: string; disputeId: string; byParty: string };
  // Sengketa OPEN melewati tenggat (booking.dispute_escalation_days) → ditandai untuk mediator; TIDAK mengubah status/dana.
  'booking.dispute.escalated': { bookingId: string; disputeId: string; ageDays: number; byParty: string; artistId?: string; promotorOrgId: string; eventName?: string };
  'booking.dispute.resolved': {
    bookingId: string; disputeId: string; outcome: 'RELEASE_TO_ARTIST' | 'REFUND_PROMOTOR';
    fee: number; splits: { partyId: string; pct: number }[]; payeeType: 'individual' | 'company'; promotorOrgId: string;
    taxPct?: number; commissionPct?: number;
    artistId?: string; // aditif (notifikasi hasil mediasi ke sisi artis)
  };

  // Finance
  'finance.payment.succeeded': { intentId: string; purpose: PaymentPurpose; referenceId: string; amount: number; payerUserId: string };
  'finance.payment.failed': { intentId: string; purpose: PaymentPurpose; referenceId: string; payerUserId?: string; amount?: number };
  'finance.escrow.released': { referenceId: string; amount: number; lines: { partyId: string; amount: number }[] };
  'finance.escrow.refunded': { referenceId: string; amount: number; promotorOrgId?: string | null; promotorUserId?: string | null };
  'finance.payout.completed': { payoutId: string; partyId: string; amount: number };
  'finance.payout.rejected': { payoutId: string; partyId: string; amount: number; reason: string };
  // Refund ke pembeli (dana keluar dari escrow lewat mitra ke metode pembayaran asal). Satu refund per invoice.
  'finance.refund.completed': { refundId: string; invoiceId: string; purpose: PaymentPurpose; referenceId: string; amount: number; payerUserId: string; reason: string };
  'finance.refund.failed': { invoiceId: string | null; purpose: PaymentPurpose; referenceId: string; reason: string; error: string };

  /** Status RAVE Pro organisasi berubah (aktif/upgrade/masa tenggang/berakhir/dibatalkan). `entitled` = hak Pro berlaku. */
  'finance.pro.changed': {
    orgId: string; plan: 'STARTER' | 'PRO' | 'LABEL' | null; status: 'ACTIVE' | 'PAST_DUE' | 'EXPIRED' | 'CANCELLED';
    entitled: boolean; periodEnd: string | null; graceUntil: string | null; cancelAtPeriodEnd: boolean;
    reason: 'ACTIVATED' | 'RENEWED' | 'UPGRADED' | 'GRACE' | 'EXPIRED' | 'CANCEL_SCHEDULED' | 'RESUMED' | 'COMPLIMENTARY' | 'REVOKED' | 'PLAN_SCHEDULED';
  };
  /** Tagihan perpanjangan RAVE Pro diterbitkan (pengingat ke pemilik organisasi). */
  'finance.pro.renewal_due': { orgId: string; plan: 'STARTER' | 'PRO' | 'LABEL'; invoiceId: string; amount: number; dueAt: string; periodEnd: string };

  /**
   * RAVE Premium (B2C): pesanan langganan lunas → iam memperpanjang masa member dari max(sekarang, akhir masa berjalan)
   * (idempoten per orderId) lalu menerbitkan iam.user.member_changed (reason SUBSCRIPTION, paidUntil, orderId).
   */
  'finance.premium.paid': { orderId: string; invoiceId: string; userId: string; plan: 'INDIVIDUAL' | 'STUDENT' | 'DUO'; cycle: 'MONTHLY' | 'YEARLY'; kind: 'NEW' | 'RENEWAL'; amount: number };
  /** Tagihan perpanjangan Premium terbit (pengingat in-app + email `subscription.renewal_reminder_days` sebelum periode berakhir). */
  'finance.premium.renewal_due': { userId: string; orderId: string; invoiceId: string; plan: 'INDIVIDUAL' | 'STUDENT' | 'DUO'; cycle: 'MONTHLY' | 'YEARLY'; amount: number; dueAt: string; periodEnd: string };
  /** Tagihan perpanjangan ditahan (paket Pelajar tanpa verifikasi yang berlaku saat periode berikut dimulai). Sekali per periode. */
  'finance.premium.renewal_held': { userId: string; plan: 'INDIVIDUAL' | 'STUDENT' | 'DUO'; periodEnd: string; reason: 'STUDENT_VERIFICATION' };
  /** Periode berakhir tanpa pembayaran perpanjangan → masa tenggang: iam memperpanjang akses sampai graceUntil. */
  'finance.premium.grace': { userId: string; periodEnd: string; graceUntil: string };
  /** Langganan berakhir (lewat tenggang / dihentikan saat tenggang / akun dihapus) → iam menurunkan ke FREE bila tidak ada masa berbayar tersisa. */
  'finance.premium.ended': { userId: string; reason: 'EXPIRED' | 'CANCELLED'; periodEnd: string | null };

  /** Statement royalti periode terbit (BRD §7.5): royalti masuk wallet pihak penerima. */
  'finance.royalty.statement_issued': { period: string; partyId: string; partyType: 'org' | 'user'; gross: number; payable: number; carryOut: number; held: number };
  /**
   * Periode royalti diterbitkan (final, tidak bisa dibuka lagi). `closedThrough` = periode terakhir yang SEMUA periode
   * sebelumnya juga sudah terbit (tidak ada periode DRAFT/APPROVED ≤ nilai ini) — batas aman retensi data mentah di playback.
   */
  'finance.royalty.period_published': { period: string; closedThrough: string; publishedAt: string };
  /**
   * Royalti lagu-lagu org artis DITAHAN di periode yang baru terbit (sekali per org per periode, saat terbit).
   * `tracks` dibatasi 20 lagu terbesar; `count`/`total` mencakup semuanya. Dilepas otomatis di periode berikutnya
   * setelah penyebab diselesaikan (mis. semua pihak menyetujui split).
   */
  'finance.royalty.held': {
    period: string;
    orgId: string;
    count: number;
    total: number;
    tracks: { trackId: string; title: string; reason: RoyaltyHeldReason; total: number }[];
  };
  /** Cadangan koreksi periode lama dilepas ke wallet. */
  'finance.royalty.reserve_released': { period: string; partyId: string; partyType: 'org' | 'user'; amount: number; payable: number };

  // Live streaming
  'live.stream.started': { streamId: string; orgId: string; artistId: string | null; title: string };
  'live.stream.ended': { streamId: string; reason: string; durationS: number; peakViewers: number };

  // Platform (Super Admin)
  'platform.settings.updated': { changes: Record<string, unknown>; version: number; byUserId: string };

  // Ticketing
  'ticketing.event.published': { eventId: string; title: string; city: string; startsAt: string; artistIds: string[]; slug: string };
  // Promotor mencantumkan artis → artis/manajemen diminta menyetujui; follower baru dinotifikasi setelah disetujui.
  'ticketing.event.artist_requested': { eventId: string; title: string; artistId: string; city: string; startsAt: string };
  'ticketing.event.artist_approved': { eventId: string; title: string; city: string; startsAt: string; artistId: string; slug: string };
  'ticketing.order.paid': { orderId: string; eventId: string; userId: string; quantity: number; amount: number };
  'ticketing.ticket.checked_in': { ticketId: string; eventId: string; gate: string };
  // Event lewat ends_at → COMPLETED; finance mencairkan escrow tiket ke promotor setelah jendela dispute.
  'ticketing.event.completed': { eventId: string; orgId: string; endedAt: string };
  'ticketing.event.cancelled': { eventId: string; orgId: string; title: string; reason: string; userIds?: string[]; refundSlaDays?: number };
  /** Jadwal/venue event PUBLISHED berubah. `userIds` = pemegang tiket (dipecah per batch bila banyak). */
  'ticketing.event.rescheduled': { eventId: string; title: string; startsAt: string; venueName: string; city: string; optOutUntil: string | null; userIds: string[] };
  /** Ticketing sudah membatalkan tiket order ini; finance mengembalikan dana sesuai porsi. */
  'ticketing.order.refund_requested': { orderId: string; eventId: string; userId: string; escrowPct: number; refundFee: boolean; reason: string };
}

export type Topic = keyof DomainEvents;
/** Sumber tunggal jenis organisasi — selaras CHECK `orgs.type` di migrasi IAM 001. */
export const ORG_TYPES = ['ARTIST', 'MANAGEMENT', 'LABEL', 'PROMOTOR', 'VENUE', 'CREATOR'] as const;
export type OrgType = (typeof ORG_TYPES)[number];
export const isOrgType = (t: string): t is OrgType => (ORG_TYPES as readonly string[]).includes(t);
/** Alasan royalti lagu ditahan (CHECK `royalty_tracks.held_reason`, migrasi finance 010). */
export type RoyaltyHeldReason = 'SPLIT_PENDING' | 'NO_RIGHTS' | 'NO_PAYEE';
export type PaymentPurpose = 'BOOKING_DP' | 'BOOKING_SETTLEMENT' | 'TICKET_ORDER' | 'SUBSCRIPTION' | 'TIP';

export interface EventEnvelope<T extends Topic = Topic> {
  id: string; // uuid, juga dipakai sebagai idempotency key konsumen
  topic: T;
  key: string; // partition key (mis. bookingId)
  payload: DomainEvents[T];
  occurredAt: string;
  producer: string;
}
