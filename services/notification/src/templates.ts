import { BOOKING_STATUS_LABEL, type BookingStatus } from '@rave/domain/booking';
import { TICKET_REFUND_REASON_LABEL, type TicketRefundReason } from '@rave/domain';

/**
 * Template notifikasi dua bahasa (#69). Yang disimpan di DB hanya kunci + parameter mentah (kode, angka, ISO);
 * judul/isi dirender saat dibaca (GET /v1/notifications, sesuai Accept-Language) atau dikirim (email/WA, sesuai locale pengguna).
 * Teks bebas (alasan, nama, judul) dipakai apa adanya. String ID harus tetap identik dengan notifikasi lama.
 */
export type Loc = 'id' | 'en';
export type Msg = { title: string; body: string };
type P = Record<string, any>;

const pick = (l: Loc, id: string, en: string) => (l === 'en' ? en : id);

// ---- Formatter sadar-locale ----
export const rupiah = (n: number, l: Loc = 'id') => (l === 'en' ? 'Rp ' + Math.round(n).toLocaleString('en-US') : 'Rp ' + Math.round(n).toLocaleString('id-ID'));
const bcp = (l: Loc) => (l === 'en' ? 'en-GB' : 'id-ID');
/** ISO → '14 Desember 2026' / '14 December 2026' (WIB). */
export const tanggal = (iso: string, l: Loc = 'id') => new Date(iso).toLocaleDateString(bcp(l), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
/** 'YYYY-MM' → 'November 2026' / 'November 2026'. */
export const periodeLabel = (period: string, l: Loc = 'id') => new Date(`${period}-15T00:00:00Z`).toLocaleDateString(bcp(l), { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** ISO → tanggal & jam WIB (tanpa akhiran zona). */
export const dateTime = (iso: string, l: Loc = 'id') => new Date(iso).toLocaleString(bcp(l), { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Jakarta' });
/** Tanggal kalender 'YYYY-MM-DD' (booking): ID apa adanya seperti sebelumnya, EN diformat. */
const day = (d: string, l: Loc) => (l === 'en' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? tanggal(`${d}T12:00:00+07:00`, 'en') : d);

// ---- Label lokal EN (label domain hanya ID) ----
const BOOKING_STATUS_EN: Record<string, string> = {
  DRAFT: 'Draft', INQUIRY: 'Inquiry', NEGOTIATING: 'Negotiating', AGREED: 'Agreed', CONTRACT_SENT: 'Contract sent', SIGNED: 'Signed',
  BOOKED: 'Booked (deposit received)', BOOKED_AND_SECURED: 'Booked & Secured', AT_RISK: 'At risk (late settlement)', SHOW_DAY: 'Show day',
  COMPLETED: 'Completed', SETTLED: 'Funds released', DECLINED: 'Declined', WITHDRAWN: 'Withdrawn by promoter', EXPIRED: 'Expired',
  CANCELLED_BY_PROMOTOR: 'Cancelled by promoter', CANCELLED_BY_ARTIST: 'Cancelled by artist', FORCE_MAJEURE: 'Force majeure', DISPUTED: 'In dispute',
};
const statusLabel = (s: string, l: Loc) => (l === 'en' ? BOOKING_STATUS_EN[s] : BOOKING_STATUS_LABEL[s as BookingStatus]) ?? s;
const REFUND_REASON_EN: Record<string, string> = {
  event_cancelled: 'Event cancelled by the organizer',
  rescheduled: 'Event schedule or venue changed',
  buyer_request: 'Buyer request',
  late_payment: 'Payment received after the reservation expired',
  admin: 'RAVE team decision',
};
const refundReason = (r: string, l: Loc) => (l === 'en' ? REFUND_REASON_EN[r] ?? 'Ticket refund' : TICKET_REFUND_REASON_LABEL[r as TicketRefundReason] ?? 'Refund tiket');
const HELD_WHY: Record<Loc, Record<string, string>> = {
  id: { SPLIT_PENDING: 'split hak belum disetujui semua pihak', NO_RIGHTS: 'registri hak (split) belum diisi', NO_PAYEE: 'ada pihak split tanpa penerima' },
  en: { SPLIT_PENDING: 'the rights split has not been approved by all parties', NO_RIGHTS: 'the rights registry (split) has not been filled in', NO_PAYEE: 'a split party has no payee' },
};
const PLAN_NAME: Record<string, string> = { STARTER: 'Starter', PRO: 'Pro', LABEL: 'Label' };
const PREMIUM_NAME: Record<Loc, Record<string, string>> = {
  id: { INDIVIDUAL: 'Individu', STUDENT: 'Pelajar', DUO: 'Duo', FREE: 'Gratis' },
  en: { INDIVIDUAL: 'Individual', STUDENT: 'Student', DUO: 'Duo', FREE: 'Free' },
};
const premiumName = (k: string, l: Loc) => PREMIUM_NAME[l][k];
const planName = (k: string) => PLAN_NAME[k] ?? k;

const proPlan = (p: P, l: Loc) => (p.plan ? pick(l, `RAVE Pro paket ${planName(p.plan)}`, `RAVE Pro ${planName(p.plan)} plan`) : 'RAVE Pro');
const proUntil = (p: P, l: Loc) => (p.periodEnd ? tanggal(p.periodEnd, l) : '');
const memUntil = (p: P, l: Loc) => (p.memberUntil ? tanggal(p.memberUntil, l) : '-');
const quoted = (s?: string | null) => (s ? ` "${s}"` : '');

type Tpl = (p: P, l: Loc) => Msg;

export const TEMPLATES = {
  'user.welcome': (_p, l) => ({
    title: pick(l, 'Selamat datang di RAVE', 'Welcome to RAVE'),
    body: pick(l, 'Dengar gratis. Datang ke panggungnya. Dukung langsung.', 'Listen for free. Show up at the stage. Support directly.'),
  }),

  // ---- Booking ----
  'booking.inquiry': (p, l) => ({
    title: pick(l, 'Inquiry booking baru', 'New booking inquiry'),
    body: pick(
      l,
      `Tawaran manggung di ${p.city} pada ${p.eventDate} dengan budget ${rupiah(p.budget)}.`,
      `A gig offer in ${p.city} on ${day(p.eventDate, l)} with a budget of ${rupiah(p.budget, l)}.`,
    ),
  }),
  'booking.offer': (p, l) => ({
    title:
      p.byParty === 'promotor'
        ? pick(l, 'Counter-offer dari promotor', 'Counter-offer from the promoter')
        : pick(l, 'Offer baru dari manajemen', 'New offer from the management'),
    body: pick(l, `Fee diajukan: ${rupiah(p.fee)}`, `Proposed fee: ${rupiah(p.fee, l)}`),
  }),
  'booking.sign_requested': (p, l) => ({
    title: pick(l, 'Giliran Anda menandatangani kontrak', "It's your turn to sign the contract"),
    body: pick(
      l,
      `${p.signedBy} sudah menandatangani kontrak${quoted(p.eventName)}. Tinjau PDF kontrak lalu tanda tangani dengan OTP.`,
      `${p.signedBy} has signed the contract${quoted(p.eventName)}. Review the contract PDF, then sign with an OTP.`,
    ),
  }),
  'booking.status': (p, l) => {
    const label = statusLabel(p.to, l);
    return {
      title: pick(l, `Status booking: ${label}`, `Booking status: ${label}`),
      body: pick(l, `Booking tanggal ${p.eventDate} kini berstatus ${label}.`, `The booking for ${day(p.eventDate, l)} is now ${label}.`),
    };
  },

  // ---- Finance ----
  'payment.received': (p, l) => ({
    title: pick(l, 'Pembayaran berhasil', 'Payment successful'),
    body: pick(
      l,
      `Pembayaran ${rupiah(p.amount)} telah diterima rekening bersama (escrow).`,
      `Your payment of ${rupiah(p.amount, l)} has been received in the escrow account.`,
    ),
  }),
  'payment.failed': (p, l) => ({
    title: pick(l, 'Pembayaran gagal', 'Payment failed'),
    body: pick(
      l,
      `${p.amount ? `Pembayaran ${rupiah(p.amount)}` : 'Pembayaran'} tidak berhasil. ${p.ticket ? 'Silakan pesan ulang tiketnya.' : 'Silakan coba bayar lagi.'}`,
      `${p.amount ? `Your payment of ${rupiah(p.amount, l)}` : 'Your payment'} did not go through. ${p.ticket ? 'Please order the tickets again.' : 'Please try paying again.'}`,
    ),
  }),
  'escrow.refunded': (p, l) => ({
    title: pick(l, 'Dana dikembalikan', 'Funds returned'),
    body: pick(
      l,
      `${rupiah(p.amount)} dari rekening bersama dikembalikan ke rekening sumber Anda.`,
      `${rupiah(p.amount, l)} from the escrow account has been returned to your source account.`,
    ),
  }),
  'escrow.released': (p, l) => ({
    title: pick(l, 'Dana dicairkan', 'Funds released'),
    body: pick(l, `${rupiah(p.amount)} masuk ke wallet Anda.`, `${rupiah(p.amount, l)} has been credited to your wallet.`),
  }),
  'royalty.statement': (p, l) => ({
    title: pick(l, `Statement royalti ${periodeLabel(p.period)} terbit`, `Royalty statement for ${periodeLabel(p.period, l)} issued`),
    body:
      p.payable > 0
        ? pick(
            l,
            `${rupiah(p.payable)} masuk ke saldo royalti Anda (bruto ${rupiah(p.gross)}). Lihat rincian per lagu, kota & sumber.`,
            `${rupiah(p.payable, l)} has been added to your royalty balance (gross ${rupiah(p.gross, l)}). See the breakdown by track, city and source.`,
          )
        : pick(
            l,
            `Royalti ${rupiah(p.gross)} tercatat; total di bawah ambang terutang sehingga dibawa ke statement berikutnya (tidak hangus).`,
            `Royalties of ${rupiah(p.gross, l)} were recorded; the total is below the payable threshold, so it carries over to the next statement (it does not expire).`,
          ),
  }),
  'royalty.held': (p, l) => {
    const why = (p.reasons as string[]).map((r) => HELD_WHY[l][r] ?? r).join('; ');
    const sample = (p.sample as string[]).map((t) => `"${t}"`).join(', ');
    return {
      title: pick(l, `Royalti ${p.count} lagu ditahan — ${periodeLabel(p.period)}`, `Royalties for ${p.count} ${p.count === 1 ? 'track' : 'tracks'} held — ${periodeLabel(p.period, l)}`),
      body: pick(
        l,
        `${rupiah(p.total)} dari ${sample}${p.count > 3 ? ` dan ${p.count - 3} lagu lain` : ''} ditahan karena ${why}. Selesaikan di Studio; royalti dilepas otomatis pada statement berikutnya.`,
        `${rupiah(p.total, l)} from ${sample}${p.count > 3 ? ` and ${p.count - 3} other ${p.count - 3 === 1 ? 'track' : 'tracks'}` : ''} is held because ${why}. Resolve this in Studio; the royalties are released automatically on the next statement.`,
      ),
    };
  },
  'royalty.reserve_released': (p, l) => ({
    title: pick(l, 'Cadangan koreksi royalti dilepas', 'Royalty correction reserve released'),
    body: pick(
      l,
      `${rupiah(p.payable)} dari cadangan periode ${periodeLabel(p.period)} masuk ke saldo royalti Anda.`,
      `${rupiah(p.payable, l)} from the ${periodeLabel(p.period, l)} reserve has been added to your royalty balance.`,
    ),
  }),

  // ---- RAVE Pro ----
  'pro.ACTIVATED': (p, l) => ({
    title: pick(l, `${proPlan(p, l)} aktif`, `${proPlan(p, l)} is active`),
    body: pick(
      l,
      `Take rate Pro, Insight Pro & fitur paket sudah berlaku hingga ${proUntil(p, l)}. Terima kasih telah berlangganan.`,
      `The Pro take rate, Insight Pro and plan features are active until ${proUntil(p, l)}. Thank you for subscribing.`,
    ),
  }),
  'pro.RENEWED': (p, l) => ({
    title: pick(l, `${proPlan(p, l)} diperpanjang`, `${proPlan(p, l)} renewed`),
    body: pick(l, `Pembayaran perpanjangan diterima. Periode berikutnya berlaku hingga ${proUntil(p, l)}.`, `Your renewal payment was received. The next period runs until ${proUntil(p, l)}.`),
  }),
  'pro.UPGRADED': (p, l) => ({
    title: pick(l, `Paket ditingkatkan: ${proPlan(p, l)}`, `Plan upgraded: ${proPlan(p, l)}`),
    body: pick(
      l,
      `Fitur paket baru langsung berlaku hingga ${proUntil(p, l)}. Sisa periode lama sudah dikreditkan.`,
      `The new plan features apply immediately until ${proUntil(p, l)}. The remainder of your previous period has been credited.`,
    ),
  }),
  'pro.COMPLIMENTARY': (p, l) => ({
    title: pick(l, `${proPlan(p, l)} komplimen dari RAVE`, `${proPlan(p, l)} complimentary from RAVE`),
    body: pick(l, `Organisasi Anda menerima ${proPlan(p, l)} hingga ${proUntil(p, l)}.`, `Your organization has received ${proPlan(p, l)} until ${proUntil(p, l)}.`),
  }),
  'pro.GRACE': (p, l) => ({
    title: pick(l, 'Perpanjangan RAVE Pro belum dibayar', 'RAVE Pro renewal is unpaid'),
    body: pick(
      l,
      `Masa tenggang hingga ${p.graceUntil ? tanggal(p.graceUntil) : '-'} — bayar tagihan perpanjangan agar take rate Pro tidak berhenti.`,
      `Grace period until ${p.graceUntil ? tanggal(p.graceUntil, l) : '-'} — pay the renewal invoice so the Pro take rate does not stop.`,
    ),
  }),
  'pro.EXPIRED': (_p, l) => ({
    title: pick(l, 'RAVE Pro berakhir', 'RAVE Pro has ended'),
    body: pick(
      l,
      'Booking baru kembali memakai take rate standar. Booking yang sudah berkontrak tetap memakai tarif di kontrak.',
      'New bookings go back to the standard take rate. Bookings that are already under contract keep the rate in their contract.',
    ),
  }),
  'pro.CANCEL_SCHEDULED': (p, l) => ({
    title: pick(l, 'RAVE Pro akan berakhir di akhir periode', 'RAVE Pro will end at the end of the period'),
    body: pick(
      l,
      `Fitur Pro tetap berlaku hingga ${proUntil(p, l)}, lalu berakhir. Tagihan perpanjangan tidak akan dikirim.`,
      `Pro features stay active until ${proUntil(p, l)}, then end. No renewal invoice will be sent.`,
    ),
  }),
  'pro.RESUMED': (p, l) => ({
    title: pick(l, 'Langganan RAVE Pro dilanjutkan', 'RAVE Pro subscription resumed'),
    body: pick(
      l,
      `Tagihan perpanjangan akan dikirim sebelum ${proUntil(p, l)}. Tidak ada debit otomatis.`,
      `A renewal invoice will be sent before ${proUntil(p, l)}. There is no automatic debit.`,
    ),
  }),
  'pro.REVOKED': (_p, l) => ({
    title: pick(l, 'RAVE Pro dicabut', 'RAVE Pro revoked'),
    body: pick(l, 'Langganan dicabut oleh tim RAVE. Hubungi dukungan bila ada pertanyaan.', 'The subscription was revoked by the RAVE team. Contact support if you have questions.'),
  }),
  'pro.renewal_due': (p, l) => ({
    title: pick(l, `Tagihan perpanjangan RAVE Pro paket ${planName(p.plan)}`, `RAVE Pro ${planName(p.plan)} plan renewal invoice`),
    body: pick(
      l,
      `${rupiah(p.amount)} (termasuk PPN) — periode berjalan berakhir ${tanggal(p.periodEnd)}. Bayar sebelum ${tanggal(p.dueAt)} agar layanan tidak terputus.`,
      `${rupiah(p.amount, l)} (including VAT) — the current period ends on ${tanggal(p.periodEnd, l)}. Pay before ${tanggal(p.dueAt, l)} to avoid an interruption.`,
    ),
  }),

  // ---- RAVE Premium ----
  'premium.SUBSCRIPTION': (p, l) => ({
    title: pick(l, `RAVE Premium ${premiumName(p.memberType, 'id') ?? 'Premium'} aktif`, `RAVE Premium ${premiumName(p.memberType, 'en') ?? 'Premium'} is active`),
    body: pick(
      l,
      `Pembayaran diterima. Premium berlaku hingga ${memUntil(p, l)}. Tagihan perpanjangan dikirim menjelang akhir periode — tidak ada debit otomatis.`,
      `Payment received. Premium is valid until ${memUntil(p, l)}. A renewal invoice is sent near the end of the period — there is no automatic debit.`,
    ),
  }),
  'premium.TRIAL': (p, l) => ({
    title: pick(l, 'Masa coba Premium dimulai', 'Your Premium trial has started'),
    body: pick(
      l,
      `Nikmati Premium gratis hingga ${memUntil(p, l)}. Setelah itu akun kembali Gratis kecuali Anda berlangganan.`,
      `Enjoy Premium for free until ${memUntil(p, l)}. After that your account returns to Free unless you subscribe.`,
    ),
  }),
  'premium.GRACE': (p, l) => ({
    title: pick(l, 'Perpanjangan Premium belum dibayar', 'Premium renewal is unpaid'),
    body: pick(
      l,
      `Akses Premium tetap aktif hingga ${memUntil(p, l)} (masa tenggang). Bayar tagihan perpanjangan agar tidak terputus.`,
      `Premium access stays active until ${memUntil(p, l)} (grace period). Pay the renewal invoice to avoid an interruption.`,
    ),
  }),
  'premium.ENDED': (_p, l) => ({
    title: pick(l, 'RAVE Premium berakhir', 'RAVE Premium has ended'),
    body: pick(l, 'Akun Anda kembali ke paket Gratis. Berlangganan lagi kapan saja dari halaman Premium.', 'Your account is back on the Free plan. You can subscribe again any time from the Premium page.'),
  }),
  'premium.DUO_JOINED': (p, l) => ({
    title: pick(l, 'Anda bergabung di RAVE Premium Duo', 'You joined RAVE Premium Duo'),
    body: pick(l, `Premium aktif hingga ${memUntil(p, l)} mengikuti paket pemilik Duo.`, `Premium is active until ${memUntil(p, l)}, following the Duo owner's plan.`),
  }),
  'premium.DUO_ENDED': (_p, l) => ({
    title: pick(l, 'Keanggotaan Duo berakhir', 'Your Duo membership has ended'),
    body: pick(l, 'Akun Anda kembali ke paket Gratis. Berlangganan sendiri kapan saja dari halaman Premium.', 'Your account is back on the Free plan. You can subscribe on your own any time from the Premium page.'),
  }),
  'premium.renewal_due': (p, l) => ({
    title: pick(l, `Tagihan perpanjangan RAVE Premium ${premiumName(p.plan, 'id')}`, `RAVE Premium ${premiumName(p.plan, 'en')} renewal invoice`),
    body: pick(
      l,
      `${rupiah(p.amount)} (termasuk PPN, ${p.cycle === 'YEARLY' ? 'tahunan' : 'bulanan'}) — periode berjalan berakhir ${tanggal(p.periodEnd)}. Bayar sebelum ${tanggal(p.dueAt)} agar Premium tidak terputus.`,
      `${rupiah(p.amount, l)} (including VAT, ${p.cycle === 'YEARLY' ? 'yearly' : 'monthly'}) — the current period ends on ${tanggal(p.periodEnd, l)}. Pay before ${tanggal(p.dueAt, l)} to keep Premium uninterrupted.`,
    ),
  }),
  'premium.renewal_held': (p, l) => ({
    title: pick(l, 'Verifikasi ulang status pelajar', 'Re-verify your student status'),
    body: pick(
      l,
      `Paket Pelajar berakhir ${tanggal(p.periodEnd)}. Tagihan perpanjangan diterbitkan setelah verifikasi pelajar Anda disetujui kembali — atau pilih paket Individu.`,
      `Your Student plan ends on ${tanggal(p.periodEnd, l)}. The renewal invoice is issued once your student verification is approved again — or choose the Individual plan.`,
    ),
  }),
  'premium.duo_invited': (p, l) => ({
    title: pick(l, `${p.ownerName} mengundang Anda ke Premium Duo`, `${p.ownerName} invited you to Premium Duo`),
    body: pick(
      l,
      `Terima undangan sebelum ${tanggal(p.expiresAt)} untuk menikmati Premium tanpa biaya.`,
      `Accept the invitation before ${tanggal(p.expiresAt, l)} to enjoy Premium at no cost.`,
    ),
  }),
  'premium.duo.ACCEPTED': (p, l) => ({
    title: pick(l, 'Undangan Duo diterima', 'Duo invitation accepted'),
    body: pick(l, `${p.memberName ?? 'Anggota'} kini berbagi Premium Duo Anda.`, `${p.memberName ?? 'A member'} is now sharing your Premium Duo.`),
  }),
  'premium.duo.DECLINED': (_p, l) => ({
    title: pick(l, 'Undangan Duo ditolak', 'Duo invitation declined'),
    body: pick(l, 'Anda dapat mengundang akun lain dari halaman Premium.', 'You can invite another account from the Premium page.'),
  }),
  'premium.duo.LEFT': (p, l) => ({
    title: pick(l, 'Anggota keluar dari Duo', 'A member left your Duo'),
    body: pick(l, `${p.memberName ?? 'Anggota'} keluar dari Duo Anda. Anda dapat mengundang akun lain.`, `${p.memberName ?? 'A member'} left your Duo. You can invite another account.`),
  }),
  'premium.student.APPROVED': (p, l) => ({
    title: pick(l, 'Status pelajar terverifikasi', 'Student status verified'),
    body: pick(
      l,
      `Paket Pelajar tersedia untuk Anda hingga ${p.validUntil ? tanggal(p.validUntil) : '-'}.`,
      `The Student plan is available to you until ${p.validUntil ? tanggal(p.validUntil, l) : '-'}.`,
    ),
  }),
  'premium.student.REJECTED': (p, l) => ({
    title: pick(l, 'Verifikasi pelajar ditolak', 'Student verification rejected'),
    body: pick(
      l,
      `Alasan: ${p.reason ?? '-'}. Anda dapat mengajukan ulang dengan bukti yang jelas.`,
      `Reason: ${p.reason ?? '-'}. You can apply again with clear proof.`,
    ),
  }),

  // ---- Payout ----
  'payout.completed': (p, l) => ({
    title: pick(l, 'Penarikan dana berhasil', 'Withdrawal successful'),
    body: pick(l, `${rupiah(p.amount)} sudah ditransfer ke rekening bank Anda.`, `${rupiah(p.amount, l)} has been transferred to your bank account.`),
  }),
  'payout.rejected': (p, l) => ({
    title: pick(l, 'Penarikan dana ditolak', 'Withdrawal rejected'),
    body: pick(
      l,
      `${rupiah(p.amount)} dikembalikan ke saldo wallet. Alasan: ${p.reason}`,
      `${rupiah(p.amount, l)} has been returned to your wallet balance. Reason: ${p.reason}`,
    ),
  }),

  // ---- Katalog ----
  'release.cover_replaced': (p, l) => ({
    title: pick(l, 'Sampul rilis diganti tim kurasi RAVE', 'Release cover replaced by the RAVE curation team'),
    body: pick(l, `Sampul "${p.title}" diganti: ${p.reason}`, `The cover of "${p.title}" was replaced: ${p.reason}`),
  }),
  'release.cover_requested': (p, l) => ({
    title: pick(l, 'Tim kurasi meminta sampul baru', 'The curation team requests a new cover'),
    body: pick(
      l,
      `Mohon unggah sampul baru untuk "${p.title}": ${p.reason}. Sampul saat ini tetap tayang sampai sampul baru disetujui.`,
      `Please upload a new cover for "${p.title}": ${p.reason}. The current cover stays live until the new one is approved.`,
    ),
  }),
  'release.cover_approved': (p, l) => ({
    title: pick(l, 'Sampul rilis diperbarui', 'Release cover updated'),
    body: pick(l, `Sampul baru "${p.title}" sudah tayang.`, `The new cover of "${p.title}" is now live.`),
  }),
  'release.cover_rejected': (p, l) => ({
    title: pick(l, 'Sampul rilis ditolak', 'Release cover rejected'),
    body: pick(
      l,
      `Sampul baru "${p.title}" tidak disetujui: ${p.reason}. Sampul lama tetap tayang.`,
      `The new cover of "${p.title}" was not approved: ${p.reason}. The old cover stays live.`,
    ),
  }),
  'release.changes_approved': (p, l) => ({
    title: pick(l, 'Perubahan rilis diterapkan', 'Release changes applied'),
    body: pick(l, `Perubahan pada "${p.title}" sudah tayang.`, `The changes to "${p.title}" are now live.`),
  }),
  'release.changes_rejected': (p, l) => ({
    title: pick(l, 'Perubahan rilis ditolak', 'Release changes rejected'),
    body: pick(
      l,
      `Perubahan pada "${p.title}" tidak disetujui: ${p.reason}. Data lama tetap tayang.`,
      `The changes to "${p.title}" were not approved: ${p.reason}. The previous data stays live.`,
    ),
  }),
  'artist.name_approved': (p, l) => ({
    title: pick(l, 'Nama artis diperbarui', 'Artist name updated'),
    body: pick(l, `Nama artis kini "${p.name}". Tautan profil tetap sama.`, `Your artist name is now "${p.name}". Your profile link stays the same.`),
  }),
  'artist.name_rejected': (p, l) => ({
    title: pick(l, 'Pengajuan nama artis ditolak', 'Artist name request rejected'),
    body: pick(
      l,
      `Nama "${p.pendingName}" tidak disetujui: ${p.reason}. Nama "${p.name}" tetap tayang.`,
      `The name "${p.pendingName}" was not approved: ${p.reason}. The name "${p.name}" stays live.`,
    ),
  }),
  'release.rejected': (p, l) => ({
    title: pick(l, 'Rilis perlu diperbaiki', 'Release needs fixes'),
    body: pick(l, `Tim QC menolak rilis: ${p.reason}`, `The QC team rejected the release: ${p.reason}`),
  }),
  'release.published': (p, l) => ({
    title: pick(l, 'Rilis baru', 'New release'),
    body: pick(l, `${p.title} sudah bisa didengar.`, `${p.title} is now available to listen.`),
  }),

  // ---- Verifikasi ----
  'kyc.verified': (p, l) => ({
    title: pick(l, 'Verifikasi identitas disetujui', 'Identity verification approved'),
    body:
      p.level === 'BUSINESS'
        ? pick(l, 'Akun bisnis Anda terverifikasi — booking & pencairan dana sudah aktif.', 'Your business account is verified — bookings and withdrawals are now enabled.')
        : pick(l, 'Identitas Anda terverifikasi — booking & pencairan dana sudah aktif.', 'Your identity is verified — bookings and withdrawals are now enabled.'),
  }),
  'verification.APPROVED': (_p, l) => ({
    title: pick(l, 'Akunmu terverifikasi ✓', 'Your account is verified ✓'),
    body: pick(
      l,
      'Badge Verified kini tampil di profilmu — tarik dana & event bertiket juga sudah terbuka.',
      'The Verified badge now shows on your profile — withdrawals and ticketed events are also unlocked.',
    ),
  }),
  'verification.REJECTED': (p, l) => ({
    title: pick(l, 'Verifikasi akun belum disetujui', 'Account verification not approved'),
    body: p.reason
      ? pick(l, `Alasan: ${p.reason}. Perbaiki datamu lalu ajukan lagi.`, `Reason: ${p.reason}. Fix your details and apply again.`)
      : pick(l, 'Perbaiki datamu lalu ajukan lagi.', 'Fix your details and apply again.'),
  }),
  'verification.REVOKED': (p, l) => ({
    title: pick(l, 'Verifikasi akun dicabut', 'Account verification revoked'),
    body: p.reason ? pick(l, `Alasan: ${p.reason}.`, `Reason: ${p.reason}.`) : pick(l, 'Hubungi dukungan RAVE untuk informasi lebih lanjut.', 'Contact RAVE support for more information.'),
  }),

  // ---- Sengketa ----
  'dispute.resolved': (p, l) => ({
    title: pick(l, 'Hasil mediasi dispute', 'Dispute mediation result'),
    body: pick(
      l,
      `Admin RAVE telah memutus dispute: ${p.outcome === 'RELEASE_TO_ARTIST' ? 'dana diteruskan ke artis' : 'dana dikembalikan ke promotor'}.`,
      `A RAVE admin has decided the dispute: ${p.outcome === 'RELEASE_TO_ARTIST' ? 'the funds are released to the artist' : 'the funds are returned to the promoter'}.`,
    ),
  }),
  'dispute.escalated': (p, l) => ({
    title: pick(l, 'Sengketa dieskalasi ke mediator RAVE', 'Dispute escalated to a RAVE mediator'),
    body: pick(
      l,
      `Sengketa booking${quoted(p.eventName)} sudah ${p.ageDays} hari belum diputus dan kini dieskalasi ke mediator RAVE. Dana tetap aman ditahan di escrow sampai ada putusan; tidak ada pencairan atau refund otomatis.`,
      `The booking dispute${quoted(p.eventName)} has gone ${p.ageDays} days without a decision and is now escalated to a RAVE mediator. Funds stay safely held in escrow until a decision is made; there is no automatic payout or refund.`,
    ),
  }),
  'dispute.escalated_admin': (p, l) => ({
    title: pick(l, 'Sengketa dieskalasi — butuh putusan mediator', 'Dispute escalated — mediator decision needed'),
    body: pick(
      l,
      `Sengketa booking${quoted(p.eventName)} sudah ${p.ageDays} hari tanpa putusan. Dana ditahan di escrow sampai Anda memutus di Dispute Center.`,
      `The booking dispute${quoted(p.eventName)} has gone ${p.ageDays} days without a decision. Funds stay held in escrow until you decide in the Dispute Center.`,
    ),
  }),

  // ---- Tiket & refund ----
  'ticket.order_paid': (p, l) => ({
    title: pick(l, 'Tiket kamu sudah terbit', 'Your tickets are ready'),
    body: pick(
      l,
      `${p.quantity} tiket (${p.amount > 0 ? rupiah(p.amount) : 'gratis'}) siap ditunjukkan di pintu masuk.`,
      `${p.quantity} ${p.quantity === 1 ? 'ticket' : 'tickets'} (${p.amount > 0 ? rupiah(p.amount, l) : 'free'}) ready to show at the entrance.`,
    ),
  }),
  'refund.booking': (p, l) => ({
    title: pick(l, 'Dana booking dikembalikan', 'Booking funds refunded'),
    body: pick(
      l,
      `${rupiah(p.amount)} dikembalikan ke metode pembayaran asal (${p.reason}).`,
      `${rupiah(p.amount, l)} has been refunded to the original payment method (${p.reason}).`,
    ),
  }),
  'refund.subscription': (p, l) => ({
    title: pick(l, 'Pembayaran RAVE Pro dikembalikan', 'RAVE Pro payment refunded'),
    body: pick(
      l,
      `${rupiah(p.amount)} dikembalikan ke metode pembayaran asal (${p.reason}). Langganan Anda tidak berubah.`,
      `${rupiah(p.amount, l)} has been refunded to the original payment method (${p.reason}). Your subscription is unchanged.`,
    ),
  }),
  'refund.ticket': (p, l) => ({
    title: pick(l, 'Dana tiket dikembalikan', 'Ticket funds refunded'),
    body: pick(
      l,
      `${refundReason(p.reason, l)}. ${rupiah(p.amount)} dikembalikan ke metode pembayaran asalmu.`,
      `${refundReason(p.reason, l)}. ${rupiah(p.amount, l)} has been refunded to your original payment method.`,
    ),
  }),

  // ---- Event ----
  'event.cancelled': (p, l) => ({
    title: pick(l, 'Event dibatalkan', 'Event cancelled'),
    body: pick(
      l,
      `${p.title} dibatalkan penyelenggara. Refund penuh (termasuk biaya layanan) diproses otomatis ke metode pembayaran asalmu${p.refundSlaDays ? ` dalam ${p.refundSlaDays} hari kerja` : ''}. Alasan: ${p.reason}`,
      `${p.title} was cancelled by the organizer. A full refund (including service fees) is processed automatically to your original payment method${p.refundSlaDays ? ` within ${p.refundSlaDays} business days` : ''}. Reason: ${p.reason}`,
    ),
  }),
  'event.rescheduled': (p, l) => {
    const when = dateTime(p.startsAt, l);
    const until = p.optOutUntil ? tanggal(p.optOutUntil, l) : null;
    return {
      title: pick(l, 'Jadwal event berubah', 'Event schedule changed'),
      body: pick(
        l,
        `${p.title} kini ${when} WIB di ${p.venueName}, ${p.city}.${until ? ` Tidak bisa hadir? Ajukan refund penuh sampai ${until}.` : ''}`,
        `${p.title} has been rescheduled to ${when} WIB at ${p.venueName}, ${p.city}.${until ? ` Can't make it? Request a full refund by ${until}.` : ''}`,
      ),
    };
  },
  'event.nearby': (p, l) => ({
    title: pick(l, 'Manggung dekatmu!', 'A gig near you!'),
    body: `${p.title} — ${p.city}`,
  }),
  'event.lineup_request': (p, l) => ({
    title: pick(l, 'Permintaan tampil di event', 'Request to perform at an event'),
    body: pick(
      l,
      `${p.title} (${p.city}) ingin mencantumkan artismu. Setujui atau tolak di Studio.`,
      `${p.title} (${p.city}) wants to list your artist. Approve or decline in Studio.`,
    ),
  }),
  'live.started': (p, l) => ({
    title: pick(l, 'Sedang LIVE sekarang', 'Live now'),
    body: p.title,
  }),
} satisfies Record<string, Tpl>;

export type TemplateKey = keyof typeof TEMPLATES;

/** Render kunci template; kunci tak dikenal / parameter rusak → `fallback` (title/body tersimpan pada baris lama). */
export function render(key: string | null | undefined, params: unknown, loc: Loc, fallback: Msg): Msg {
  const t = key ? (TEMPLATES as Record<string, Tpl>)[key] : undefined;
  if (!t) return fallback;
  try {
    return t((params ?? {}) as P, loc);
  } catch {
    return fallback;
  }
}

/** Locale dari kode bahasa pengguna ('en', 'en-US', …); selain Inggris → Indonesia. */
export const toLoc = (x: string | null | undefined): Loc => (x?.toLowerCase().startsWith('en') ? 'en' : 'id');
