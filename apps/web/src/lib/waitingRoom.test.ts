import { beforeAll, describe, expect, it } from 'vitest';
import { ensureLocale } from '@/lib/i18n';
import { ApiError } from './api';
import { admittedLeftMs, isPolling, isWaitingRoomError, pollDelayMs } from './waitingRoom';

// Kamus dimuat lazy per namespace (#114) — muat dulu sebelum menguji teks.
beforeAll(() => ensureLocale('id', ['common']));

describe('waitingRoom', () => {
  it('pollDelayMs: minimal 3 detik', () => {
    expect(pollDelayMs(1)).toBe(3000);
    expect(pollDelayMs(0)).toBe(3000);
    expect(pollDelayMs(undefined)).toBe(3000);
    expect(pollDelayMs(NaN)).toBe(3000);
    expect(pollDelayMs(8)).toBe(8000);
  });
  it('isWaitingRoomError hanya 409 + code WAITING_ROOM', () => {
    expect(isWaitingRoomError(new ApiError(409, { code: 'WAITING_ROOM', detail: 'x' }))).toBe(true);
    expect(isWaitingRoomError(new ApiError(409, { code: 'SOLD_OUT' }))).toBe(false);
    expect(isWaitingRoomError(new ApiError(400, { code: 'WAITING_ROOM' }))).toBe(false);
    expect(isWaitingRoomError(new Error('x'))).toBe(false);
  });
  it('isPolling hanya waiting', () => {
    expect(isPolling('waiting')).toBe(true);
    expect(isPolling('admitted')).toBe(false);
  });
  it('admittedLeftMs', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    expect(admittedLeftMs({ admitted_until: '2026-12-14T10:05:00Z' }, now)).toBe(300_000);
    expect(admittedLeftMs({ admitted_until: '2026-12-14T09:00:00Z' }, now)).toBe(0);
    expect(admittedLeftMs({ admitted_until: null }, now)).toBe(0);
    expect(admittedLeftMs(null, now)).toBe(0);
  });
});
