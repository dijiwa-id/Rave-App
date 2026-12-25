import { describe, expect, it } from 'vitest';
import { userErrorMessage } from './userError';

const t = { generic: 'Ada gangguan', offline: 'Tidak ada koneksi' };
const apiErr = (status: number, problem: Record<string, unknown>, message = 'raw') => Object.assign(new Error(message), { status, problem });

describe('userErrorMessage', () => {
  it('offline → teks offline', () => expect(userErrorMessage(new Error('x'), t, false)).toBe(t.offline));
  it('4xx dengan detail → detail API', () => expect(userErrorMessage(apiErr(404, { detail: 'Playlist tidak ditemukan' }), t, true)).toBe('Playlist tidak ditemukan'));
  it('5xx tidak membocorkan pesan mentah', () => expect(userErrorMessage(apiErr(500, { detail: 'pg: connection refused' }, 'pg: connection refused'), t, true)).toBe(t.generic));
  it('error biasa / TypeError → generik', () => {
    expect(userErrorMessage(new TypeError('Failed to fetch'), t, true)).toBe(t.generic);
    expect(userErrorMessage(undefined, t, true)).toBe(t.generic);
  });
  it('pemeliharaan 503 → pesan yang sudah disusun', () =>
    expect(userErrorMessage(apiErr(503, { type: 'x/maintenance' }, 'Sedang pemeliharaan'), t, true)).toBe('Sedang pemeliharaan'));
  it('4xx tanpa detail → generik', () => expect(userErrorMessage(apiErr(400, { title: 'Bad Request' }, 'Bad Request'), t, true)).toBe(t.generic));
});
