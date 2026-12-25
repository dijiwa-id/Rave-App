import { describe, expect, it } from 'vitest';
import { decideAlertPlacement } from './dashboardGate';

describe('decideAlertPlacement', () => {
  it('menunggu selama inti belum siap', () => expect(decideAlertPlacement({ coreSettled: false, alertsSettled: true, elapsedMs: 300 })).toBeNull());
  it('menunggu peringatan sebelum batas waktu', () => expect(decideAlertPlacement({ coreSettled: true, alertsSettled: false, elapsedMs: 800 })).toBeNull());
  it('semua siap → peringatan di atas', () => expect(decideAlertPlacement({ coreSettled: true, alertsSettled: true, elapsedMs: 800 })).toBe('top'));
  it('peringatan lambat → konten dulu, peringatan di bawah', () => expect(decideAlertPlacement({ coreSettled: true, alertsSettled: false, elapsedMs: 1600 })).toBe('bottom'));
  it('inti macet melewati batas → tetap render', () => {
    expect(decideAlertPlacement({ coreSettled: false, alertsSettled: false, elapsedMs: 4100 })).toBe('bottom');
    expect(decideAlertPlacement({ coreSettled: false, alertsSettled: true, elapsedMs: 4100 })).toBe('top');
  });
});
