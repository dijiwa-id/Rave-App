import { describe, expect, it } from 'vitest';
import { nextCursor, pageParams } from './helpers.js';

const enc = (s: string) => Buffer.from(s).toString('base64url');

describe('pageParams cursor', () => {
  it('cursor valid dibulatkan ke offset; bulak-balik dengan nextCursor', () => {
    expect(pageParams({ cursor: nextCursor(0, 20, 20)! }).offset).toBe(20);
    expect(pageParams({}).offset).toBe(0);
  });
  it.each(['-5', '1.5', 'abc', 'Infinity', '1e999', '', '9007199254740993'])('cursor tak valid %j → offset 0 (tidak negatif/pecahan)', (raw) => {
    expect(pageParams({ cursor: enc(raw) }).offset).toBe(0);
  });
  it('cursor bukan base64 → 0', () => {
    expect(pageParams({ cursor: '!!!' }).offset).toBe(0);
  });
});
