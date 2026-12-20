import { beforeAll, describe, expect, it } from 'vitest';
import { ensureLocale } from '@/lib/i18n';
import { bookingStatusLabel } from './common';

// Kamus dimuat lazy per namespace (#114) — muat dulu sebelum menguji teks.
beforeAll(() => ensureLocale('id', ['common', 'b2b']));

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
