import { describe, expect, it } from 'vitest';
import { coerceSetting, SETTING_GROUPS, SETTINGS, SETTINGS_BY_KEY, settingDefaults } from './settings.js';

describe('pengaturan ruang tunggu (#36 tahap B)', () => {
  it('grup ticketing ada; empat pengaturan dengan default & batas sesuai kontrak', () => {
    expect(SETTING_GROUPS.ticketing.label).toBe('Penjualan Tiket');
    const d = settingDefaults();
    expect(d['ticketing.waiting_room_enabled']).toBe(false); // mati bawaan
    expect(d['ticketing.waiting_room_quota_threshold']).toBe(1000);
    expect(d['ticketing.waiting_room_admit_per_minute']).toBe(300);
    expect(d['ticketing.waiting_room_admission_minutes']).toBe(10);
    for (const k of Object.keys(d).filter((k) => k.startsWith('ticketing.'))) {
      expect(SETTINGS_BY_KEY[k].group).toBe('ticketing');
      expect(SETTINGS_BY_KEY[k].consumers).toContain('ticketing');
    }
    expect(SETTINGS.filter((s) => s.group === 'ticketing')).toHaveLength(4);
  });
  it('rentang divalidasi', () => {
    expect(coerceSetting('ticketing.waiting_room_quota_threshold', 50)).toBe(50);
    expect(() => coerceSetting('ticketing.waiting_room_quota_threshold', 49)).toThrow();
    expect(coerceSetting('ticketing.waiting_room_quota_threshold', 1_000_000)).toBe(1_000_000);
    expect(() => coerceSetting('ticketing.waiting_room_quota_threshold', 1_000_001)).toThrow();
    expect(() => coerceSetting('ticketing.waiting_room_admit_per_minute', 9)).toThrow();
    expect(coerceSetting('ticketing.waiting_room_admit_per_minute', 10_000)).toBe(10_000);
    expect(() => coerceSetting('ticketing.waiting_room_admit_per_minute', 10_001)).toThrow();
    expect(() => coerceSetting('ticketing.waiting_room_admission_minutes', 1)).toThrow();
    expect(coerceSetting('ticketing.waiting_room_admission_minutes', 30)).toBe(30);
    expect(() => coerceSetting('ticketing.waiting_room_admission_minutes', 31)).toThrow();
    expect(coerceSetting('ticketing.waiting_room_enabled', true)).toBe(true);
  });
});
