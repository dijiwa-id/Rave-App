// #69: template notifikasi dua bahasa — kelengkapan fixture, isi tidak rusak, nominal hadir di kedua bahasa.
import { describe, expect, it } from 'vitest';
import { TEMPLATES, render, tanggal, rupiah, type TemplateKey } from './templates.js';

const D = '2026-12-14T10:00:00.000Z';
const FIX: Record<TemplateKey, Record<string, unknown>> = {
  'user.welcome': {},
  'booking.inquiry': { city: 'Bandung', eventDate: '2026-12-20', budget: 15000000 },
  'booking.offer': { byParty: 'promotor', fee: 12500000 },
  'booking.sign_requested': { signedBy: 'Promotor X', eventName: 'Pensi Uji' },
  'booking.status': { to: 'BOOKED', eventDate: '2026-12-20' },
  'payment.received': { amount: 7500000 },
  'payment.failed': { amount: 250000, ticket: true },
  'escrow.refunded': { amount: 3000000 },
  'escrow.released': { amount: 4200000 },
  'royalty.statement': { period: '2026-09', payable: 1250000, gross: 1500000 },
  'royalty.held': { period: '2026-09', count: 5, total: 12500, sample: ['Senja', 'Fajar', 'Hujan'], reasons: ['SPLIT_PENDING', 'NO_RIGHTS'] },
  'royalty.reserve_released': { payable: 98000, period: '2026-08' },
  'pro.ACTIVATED': { plan: 'PRO', periodEnd: D },
  'pro.RENEWED': { plan: 'PRO', periodEnd: D },
  'pro.UPGRADED': { plan: 'LABEL', periodEnd: D },
  'pro.COMPLIMENTARY': { plan: 'STARTER', periodEnd: D },
  'pro.GRACE': { plan: 'PRO', graceUntil: D },
  'pro.EXPIRED': {},
  'pro.CANCEL_SCHEDULED': { plan: 'PRO', periodEnd: D },
  'pro.RESUMED': { plan: 'PRO', periodEnd: D },
  'pro.REVOKED': {},
  'pro.renewal_due': { plan: 'PRO', amount: 555000, periodEnd: D, dueAt: D },
  'premium.SUBSCRIPTION': { memberType: 'INDIVIDUAL', memberUntil: D },
  'premium.TRIAL': { memberType: 'INDIVIDUAL', memberUntil: D },
  'premium.GRACE': { memberType: 'INDIVIDUAL', memberUntil: D },
  'premium.ENDED': {},
  'premium.DUO_JOINED': { memberType: 'DUO', memberUntil: D },
  'premium.DUO_ENDED': {},
  'premium.renewal_due': { plan: 'STUDENT', amount: 29000, cycle: 'YEARLY', periodEnd: D, dueAt: D },
  'premium.renewal_held': { periodEnd: D },
  'premium.duo_invited': { ownerName: 'Rani', expiresAt: D },
  'premium.duo.ACCEPTED': { memberName: 'Dimas' },
  'premium.duo.DECLINED': {},
  'premium.duo.LEFT': { memberName: 'Dimas' },
  'premium.student.APPROVED': { validUntil: D },
  'premium.student.REJECTED': { reason: 'Foto buram' },
  'payout.completed': { amount: 2500000 },
  'payout.rejected': { amount: 2500000, reason: 'Rekening tidak sesuai' },
  'release.cover_replaced': { title: 'Senja', reason: 'Resolusi rendah' },
  'release.cover_requested': { title: 'Senja', reason: 'Resolusi rendah' },
  'release.cover_approved': { title: 'Senja' },
  'release.cover_rejected': { title: 'Senja', reason: 'Buram' },
  'release.changes_approved': { title: 'Senja' },
  'release.changes_rejected': { title: 'Senja', reason: 'Tidak lengkap' },
  'artist.name_approved': { name: 'Nama Baru' },
  'artist.name_rejected': { pendingName: 'Nama Baru', name: 'Nama Lama', reason: 'Mirip artis lain' },
  'release.rejected': { reason: 'Audio clipping' },
  'release.published': { title: 'Senja' },
  'kyc.verified': { level: 'BUSINESS' },
  'verification.APPROVED': {},
  'verification.REJECTED': { reason: 'KTP buram' },
  'verification.REVOKED': { reason: 'Pelanggaran' },
  'dispute.resolved': { outcome: 'RELEASE_TO_ARTIST' },
  'dispute.escalated': { eventName: 'Pensi Uji', ageDays: 15 },
  'dispute.escalated_admin': { eventName: 'Pensi Uji', ageDays: 15 },
  'ticket.order_paid': { quantity: 2, amount: 350000 },
  'refund.booking': { amount: 5000000, reason: 'Dibatalkan promotor' },
  'refund.subscription': { amount: 555000, reason: 'Pembayaran ganda' },
  'refund.ticket': { reason: 'event_cancelled', amount: 350000 },
  'event.cancelled': { title: 'Pensi Uji', refundSlaDays: 7, reason: 'Cuaca ekstrem' },
  'event.rescheduled': { title: 'Pensi Uji', startsAt: D, venueName: 'GOR Satria', city: 'Purwokerto', optOutUntil: D },
  'event.nearby': { title: 'Pensi Uji', city: 'Purwokerto' },
  'event.lineup_request': { title: 'Pensi Uji', city: 'Purwokerto' },
  'live.started': { title: 'Live Akustik' },
};
const KEYS = Object.keys(TEMPLATES) as TemplateKey[];
// Template yang memuat nominal rupiah → harus hadir di kedua bahasa.
const MONEY: Partial<Record<TemplateKey, number>> = {
  'booking.inquiry': 15000000, 'booking.offer': 12500000, 'payment.received': 7500000, 'payment.failed': 250000, 'escrow.refunded': 3000000,
  'escrow.released': 4200000, 'royalty.statement': 1250000, 'royalty.held': 12500, 'royalty.reserve_released': 98000, 'pro.renewal_due': 555000,
  'premium.renewal_due': 29000, 'payout.completed': 2500000, 'payout.rejected': 2500000, 'ticket.order_paid': 350000, 'refund.booking': 5000000,
  'refund.subscription': 555000, 'refund.ticket': 350000,
};

describe('template notifikasi', () => {
  it('setiap kunci punya fixture dan sebaliknya (tes kelengkapan)', () => {
    expect(Object.keys(FIX).sort()).toEqual([...KEYS].sort());
  });

  it.each(KEYS)('%s: id & en terisi, tanpa undefined/NaN, en ≠ id', (k) => {
    const id = render(k, FIX[k], 'id', { title: 'F', body: 'F' });
    const en = render(k, FIX[k], 'en', { title: 'F', body: 'F' });
    for (const m of [id, en]) {
      expect(m.title.trim()).not.toBe('');
      expect(m.body.trim()).not.toBe('');
      expect(`${m.title} ${m.body}`).not.toMatch(/undefined|NaN|\[object/);
    }
    expect(`${en.title} ${en.body}`).not.toBe(`${id.title} ${id.body}`);
  });

  it('nominal & tanggal hadir di kedua bahasa', () => {
    for (const [k, n] of Object.entries(MONEY) as [TemplateKey, number][]) {
      expect(render(k, FIX[k], 'id', { title: '', body: '' }).body, k).toContain(rupiah(n, 'id'));
      expect(render(k, FIX[k], 'en', { title: '', body: '' }).body, k).toContain(rupiah(n, 'en'));
    }
    for (const k of ['pro.ACTIVATED', 'pro.renewal_due', 'premium.renewal_held', 'event.rescheduled'] as const) {
      expect(render(k, FIX[k], 'id', { title: '', body: '' }).body).toContain(tanggal(D, 'id'));
      expect(render(k, FIX[k], 'en', { title: '', body: '' }).body).toContain(tanggal(D, 'en'));
    }
    expect(tanggal(D, 'en')).toBe('14 December 2026');
    expect(tanggal(D, 'id')).toBe('14 Desember 2026');
  });

  it('terjemahan label: status booking, alasan refund, alasan royalti ditahan', () => {
    expect(render('booking.status', FIX['booking.status'], 'en', { title: '', body: '' }).title).toBe('Booking status: Booked (deposit received)');
    expect(render('booking.status', FIX['booking.status'], 'id', { title: '', body: '' }).title).toBe('Status booking: Booked (DP diterima)');
    expect(render('refund.ticket', FIX['refund.ticket'], 'en', { title: '', body: '' }).body).toMatch(/^Event cancelled by the organizer\./);
    expect(render('royalty.held', FIX['royalty.held'], 'en', { title: '', body: '' }).body).toContain('the rights split has not been approved by all parties');
  });

  it('kunci tak dikenal / null / parameter rusak → fallback', () => {
    const fb = { title: 'T lama', body: 'B lama' };
    expect(render('tidak.ada', {}, 'en', fb)).toEqual(fb);
    expect(render(null, null, 'en', fb)).toEqual(fb);
    expect(render('royalty.held', {}, 'en', fb)).toEqual(fb); // params kosong → throw → fallback
  });
});
