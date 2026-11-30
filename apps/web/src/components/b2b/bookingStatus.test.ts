import { describe, expect, it } from 'vitest';
import { bookingStatusLabel } from './common';

describe('bookingStatusLabel (peta status booking)', () => {
  it('status dikenal & status baru WITHDRAWN', () => {
    expect(bookingStatusLabel('INQUIRY')).toBe('Inquiry');
    expect(bookingStatusLabel('WITHDRAWN')).toBe('Ditarik promotor');
  });

  it('status tak dikenal / kosong → label generik, tidak melempar & tidak menampilkan kode mentah', () => {
    expect(bookingStatusLabel('SOMETHING_NEW')).toBe('Status lain');
    expect(bookingStatusLabel('toString')).toBe('Status lain');
    expect(bookingStatusLabel(undefined)).toBe('Status lain');
    expect(bookingStatusLabel('')).toBe('Status lain');
  });
});
