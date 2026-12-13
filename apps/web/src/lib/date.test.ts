import { describe, expect, it } from 'vitest';
import { todayWib } from './date';

describe('todayWib', () => {
  it('memakai tanggal WIB, bukan UTC', () => {
    expect(todayWib(Date.parse('2026-12-13T17:30:00Z'))).toBe('2026-12-14');
    expect(todayWib(Date.parse('2026-12-13T16:59:00Z'))).toBe('2026-12-13');
  });
});
