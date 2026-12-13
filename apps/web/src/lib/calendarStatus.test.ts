import { describe, expect, it } from 'vitest';
import id from '../locales/id/b2b';
import en from '../locales/en/b2b';
import { CAL_STATUS } from '../pages/studio/Calendar';
import { label } from './label';

describe('label status kalender', () => {
  it('setiap kode warna punya label id & en', () => {
    for (const k of Object.keys(CAL_STATUS)) {
      expect(id.studio.calendar.status).toHaveProperty(k);
      expect(en.studio.calendar.status).toHaveProperty(k);
    }
  });
  it('BOOKED_AND_SECURED = lunas (id)', () => {
    expect(label(id.studio.calendar.status, 'BOOKED_AND_SECURED')).toBe('Booked & Lunas');
    expect(id.bookingStatus.BOOKED_AND_SECURED).toBe('Booked & Lunas');
  });
  it('kode tak dikenal tidak tampil mentah', () => {
    expect(label(id.studio.calendar.status, 'SOME_NEW')).toBe('Some new');
  });
});
