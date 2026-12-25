import { describe, expect, it } from 'vitest';
import { capacityView, hasNumbers, refreshOutcome, visiblePrefixes } from './s3Capacity';

describe('s3Capacity', () => {
  it('capacityView memetakan status', () => {
    expect(capacityView({ status: 'ok' })).toBe('ok');
    expect(capacityView({ status: 'list_denied' })).toBe('denied');
    expect(capacityView({ status: 'never' })).toBe('never');
    expect(capacityView({ status: 'error' })).toBe('error');
  });
  it('hasNumbers: list_denied dengan hitung sukses lama tetap menampilkan angka', () => {
    expect(hasNumbers({ status: 'list_denied', last_ok_at: '2026-12-21T00:00:00Z' })).toBe(true);
    expect(hasNumbers({ status: 'never', last_ok_at: null })).toBe(false);
  });
  it('refreshOutcome 409/429', () => {
    expect(refreshOutcome(409, {})).toEqual({ kind: 'notS3' });
    expect(refreshOutcome(429, { retry_after_s: 12.3 })).toEqual({ kind: 'wait', seconds: 13 });
    expect(refreshOutcome(429, {})).toEqual({ kind: 'wait', seconds: null });
    expect(refreshOutcome(500, {})).toEqual({ kind: 'other' });
  });
  it('visiblePrefixes membuang prefiks kosong dan mengurutkan', () => {
    const r = visiblePrefixes({ by_prefix: [{ prefix: 'a/', bytes: 1, objects: 1 }, { prefix: 'b/', bytes: 0, objects: 0 }, { prefix: 'c/', bytes: 9, objects: 2 }] });
    expect(r.map((x) => x.prefix)).toEqual(['c/', 'a/']);
  });
});
