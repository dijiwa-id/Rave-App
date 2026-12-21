// Cache total impresi kampanye berkuota (#114, keputusan pemilik 2026-12-21): TTL 15 dtk, single-flight, `fresh` melewati cache.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QUOTA_TOTALS_TTL_MS, quotaTotalsCached, resetQuotaTotalsCache } from './serving.js';

function fakeDb(rows: () => { campaign_id: string; n: number }[]) {
  const query = vi.fn(async () => rows());
  return { db: { query } as any, query };
}

describe('ads: cache total impresi berkuota', () => {
  afterEach(() => { resetQuotaTotalsCache(); vi.useRealTimers(); });

  it('memakai cache dalam TTL dan memuat ulang sesudahnya', async () => {
    vi.useFakeTimers();
    let n = 5;
    const { db, query } = fakeDb(() => [{ campaign_id: 'a', n }]);
    expect((await quotaTotalsCached(db)).get('a')).toBe(5);
    n = 9;
    vi.advanceTimersByTime(QUOTA_TOTALS_TTL_MS - 1);
    expect((await quotaTotalsCached(db)).get('a')).toBe(5);
    expect(query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    expect((await quotaTotalsCached(db)).get('a')).toBe(9);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('single-flight: permintaan bersamaan hanya satu query', async () => {
    const { db, query } = fakeDb(() => [{ campaign_id: 'a', n: 1 }]);
    await Promise.all([quotaTotalsCached(db), quotaTotalsCached(db), quotaTotalsCached(db)]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('fresh (simulator admin) selalu query langsung tanpa mengubah cache', async () => {
    let n = 1;
    const { db, query } = fakeDb(() => [{ campaign_id: 'a', n }]);
    await quotaTotalsCached(db);
    n = 2;
    expect((await quotaTotalsCached(db, { fresh: true })).get('a')).toBe(2);
    expect((await quotaTotalsCached(db)).get('a')).toBe(1);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('kegagalan query tidak meracuni cache', async () => {
    let fail = true;
    const query = vi.fn(async () => { if (fail) throw new Error('db'); return [{ campaign_id: 'a', n: 3 }]; });
    await expect(quotaTotalsCached({ query } as any)).rejects.toThrow('db');
    fail = false;
    expect((await quotaTotalsCached({ query } as any)).get('a')).toBe(3);
  });
});
