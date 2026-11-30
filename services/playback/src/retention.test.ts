import { describe, expect, it } from 'vitest';
import { periodRange } from '@rave/domain';
import { fakeDb } from '@rave/service-kit/testing';
import { PLAY_EVENTS_MIN_RETENTION_DAYS, purgePlayEvents, retentionConsumers, retentionCutoff } from './retention.js';

const DAY = 86_400_000;
const NOW = new Date('2026-11-30T05:00:00Z');

describe('retentionCutoff', () => {
  it('belum ada periode tertutup → null (tidak ada yang dihapus)', () => {
    expect(retentionCutoff(NOW, 90, null)).toBeNull();
    expect(retentionCutoff(NOW, 90, undefined)).toBeNull();
    expect(retentionCutoff(NOW, 90, '2026-13')).toBeNull();
  });

  it('periode tertutup lama → batas = akhir periode itu (periode terbuka sesudahnya tidak tersentuh)', () => {
    expect(retentionCutoff(NOW, 90, '2026-03')).toEqual(periodRange('2026-03').to);
  });

  it('periode tertutup baru → batas = now - retensi', () => {
    expect(retentionCutoff(NOW, 120, '2026-10')).toEqual(new Date(NOW.getTime() - 120 * DAY));
  });

  it('retensi di bawah minimum / tidak valid dipaksa ke 90 hari', () => {
    const min = new Date(NOW.getTime() - PLAY_EVENTS_MIN_RETENTION_DAYS * DAY);
    expect(retentionCutoff(NOW, 7, '2026-10')).toEqual(min);
    expect(retentionCutoff(NOW, Number.NaN, '2026-10')).toEqual(min);
  });
});

describe('purgePlayEvents (loop batch)', () => {
  const run = (results: { scanned: number; deleted: number }[]) => {
    let i = 0;
    const { db } = fakeDb((sql) => {
      if (sql.startsWith('WITH head AS')) return [results[i++] ?? { scanned: 0, deleted: 0 }];
      throw new Error('SQL tak terduga: ' + sql);
    });
    return { db, calls: () => i };
  };

  it('lanjut selama batch penuh terhapus; berhenti saat batas tercapai', async () => {
    const f = run([
      { scanned: 5, deleted: 5 },
      { scanned: 5, deleted: 5 },
      { scanned: 5, deleted: 2 },
      { scanned: 5, deleted: 5 },
    ]);
    expect(await purgePlayEvents(f.db, NOW, { batch: 5, rounds: 10 })).toBe(12);
    expect(f.calls()).toBe(3);
  });

  it('berhenti saat tabel habis dan dibatasi jumlah putaran', async () => {
    const a = run([{ scanned: 3, deleted: 3 }]);
    expect(await purgePlayEvents(a.db, NOW, { batch: 5, rounds: 10 })).toBe(3);
    expect(a.calls()).toBe(1);
    const b = run(Array.from({ length: 10 }, () => ({ scanned: 5, deleted: 5 })));
    expect(await purgePlayEvents(b.db, NOW, { batch: 5, rounds: 4 })).toBe(20);
    expect(b.calls()).toBe(4);
  });
});

describe('consumer finance.royalty.period_published', () => {
  const evt = (payload: any) => ({ id: 'e1', topic: 'finance.royalty.period_published', key: 'k', occurredAt: NOW.toISOString(), producer: 'finance', payload }) as any;

  it('menulis read model dengan pengaman urutan event', async () => {
    const seen: { sql: string; params: any[] }[] = [];
    const { db } = fakeDb((sql, params) => {
      seen.push({ sql, params });
      return [];
    });
    await db.tx((c) => retentionConsumers()['finance.royalty.period_published']!(evt({ period: '2026-10', closedThrough: '2026-10', publishedAt: NOW.toISOString() }), c));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sql).toMatch(/INSERT INTO royalty_closed .* WHERE royalty_closed.event_at <= EXCLUDED.event_at/);
    expect(seen[0]!.params).toEqual(['2026-10', NOW]);
  });

  it('payload tidak valid → galat (masuk dead letter, tidak ditelan)', async () => {
    const { db, queries } = fakeDb(() => []);
    const h = retentionConsumers()['finance.royalty.period_published']!;
    await expect(db.tx((c) => h(evt({ period: '2026-10', closedThrough: 'x', publishedAt: NOW.toISOString() }), c))).rejects.toThrow(/tidak valid/);
    await expect(db.tx((c) => h(evt({ period: '2026-10', closedThrough: '2026-10', publishedAt: 'bukan-tanggal' }), c))).rejects.toThrow(/tidak valid/);
    expect(queries).toHaveLength(0);
  });
});
