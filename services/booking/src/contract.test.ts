import { describe, expect, it } from 'vitest';
import { BOOKING_STATUS_LABEL, TERMINAL_STATUSES, calendarStatusFor, canTransition, contactRevealed } from '@rave/domain';
import { renderContract, TEMPLATE_VERSION } from './contract.js';

const b: any = {
  id: 'b-1',
  event_name: 'Pensi Uji',
  event_date: '2026-12-01',
  start_time: '19:30',
  duration_min: 60,
  venue: 'Aula',
  city: 'Bandung',
  capacity: 1000,
  category: 'PENSI',
  format: 'FULL_BAND',
  dp_pct: 50,
  settlement_days_before: 7,
};

describe('templat kontrak booking (§8.7)', () => {
  const { body, sha256 } = renderContract({ b, fee: 20_000_000, artistName: 'Senja', artistCity: 'Bandung', promotorName: 'Pensi', rider: { soundcheck_minutes: 45 }, riderNotes: null });
  it('memuat seluruh klausul wajib', () => {
    for (const h of ['Para Pihak', 'Detail Pertunjukan', 'Fee, Termin & Rekening Bersama', 'Rider', 'Dokumentasi', 'Radius & Eksklusivitas', 'Pembatalan', 'Keamanan', 'Penyelesaian Sengketa']) {
      expect(body).toContain(h);
    }
    expect(body).toContain(TEMPLATE_VERSION);
    expect(body).toContain('Rp 10.000.000'); // DP 50%
  });
  it('hash deterministik', () => {
    expect(renderContract({ b, fee: 20_000_000, artistName: 'Senja', artistCity: 'Bandung', promotorName: 'Pensi', rider: { soundcheck_minutes: 45 }, riderNotes: null }).sha256).toBe(sha256);
  });
  it('batal sebelum tanda tangan diizinkan, setelah SIGNED tidak lewat DECLINED/WITHDRAWN', () => {
    expect(canTransition('CONTRACT_SENT', 'DECLINED', 'management')).toBe(true);
    expect(canTransition('CONTRACT_SENT', 'WITHDRAWN', 'promotor')).toBe(true);
    expect(canTransition('SIGNED', 'DECLINED', 'management')).toBe(false);
    expect(canTransition('SIGNED', 'WITHDRAWN', 'promotor')).toBe(false);
  });
  // Bug-hunt #9: "ditarik promotor" dibedakan dari "ditolak artis".
  it.each(['INQUIRY', 'NEGOTIATING', 'AGREED', 'CONTRACT_SENT'] as const)('%s: promotor → WITHDRAWN, bukan DECLINED; manajemen → DECLINED, bukan WITHDRAWN', (s) => {
    expect(canTransition(s, 'WITHDRAWN', 'promotor')).toBe(true);
    expect(canTransition(s, 'DECLINED', 'promotor')).toBe(false);
    expect(canTransition(s, 'DECLINED', 'management')).toBe(true);
    expect(canTransition(s, 'WITHDRAWN', 'management')).toBe(false);
  });
  it('WITHDRAWN terminal, berlabel, tanpa slot kalender & kontak tetap tersamar', () => {
    expect(TERMINAL_STATUSES).toContain('WITHDRAWN');
    expect(BOOKING_STATUS_LABEL.WITHDRAWN).toBe('Ditarik Promotor');
    expect(calendarStatusFor('WITHDRAWN')).toBeNull();
    expect(contactRevealed('WITHDRAWN')).toBe(false);
  });
});
