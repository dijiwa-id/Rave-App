// #11 (B6): notifikasi eskalasi sengketa ke kedua pihak; menegaskan dana tetap ditahan, idempoten per event.
import { describe, expect, it } from 'vitest';
import { fakeDb } from '@rave/service-kit/testing';
import { consumers } from './consumers.js';

describe('notifikasi booking.dispute.escalated', () => {
  it('ke sisi artis & promotor, kategori booking, menyebut dana tetap ditahan tanpa refund/pencairan otomatis', async () => {
    const calls: { sql: string; p: any[] }[] = [];
    const f = fakeDb((sql, p) => {
      calls.push({ sql, p });
      if (/FROM org_members/i.test(sql)) return p[0] === 'org-promotor' ? [{ user_id: 'u-promotor' }] : [{ user_id: 'u-artis' }];
      return [];
    });
    const c = consumers({ log: { warn() {}, info() {}, error() {} } } as any)['booking.dispute.escalated']!;
    const payload = { bookingId: 'b1', disputeId: 'd1', ageDays: 15, byParty: 'promotor', artistId: 'art-1', promotorOrgId: 'org-promotor', eventName: 'Pensi Uji' };
    await f.db.tx((tx: any) => c({ id: 'evt-9', topic: 'booking.dispute.escalated', key: 'b1', payload } as any, tx));
    const ins = calls.filter((x) => /INSERT INTO notifications/i.test(x.sql));
    expect(ins.length).toBe(2);
    for (const i of ins) {
      expect(i.p).toContain('evt-9');
      expect(i.p).toContain('booking');
      expect(i.p.join(' ')).toMatch(/dieskalasi ke mediator RAVE/);
      expect(i.p.join(' ')).toMatch(/Dana tetap aman ditahan/);
    }
    expect(ins.flatMap((i) => i.p.at(-1))).toEqual(expect.arrayContaining(['u-promotor', 'u-artis']));
  });
});
