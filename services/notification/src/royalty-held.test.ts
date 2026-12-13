// Bug-hunt #7: notifikasi royalti tertahan ke anggota org artis, idempoten per event.
import { describe, expect, it } from 'vitest';
import { fakeDb } from '@rave/service-kit/testing';
import { consumers, royaltyHeldMessage } from './consumers.js';
import { render } from './templates.js';

const ORG = '0190a000-0000-7000-8000-00000000a001';
const payload = {
  period: '2026-09',
  orgId: ORG,
  count: 5,
  total: 12500,
  tracks: [
    { trackId: 't1', title: 'Senja', reason: 'SPLIT_PENDING' as const, total: 9000 },
    { trackId: 't2', title: 'Fajar', reason: 'SPLIT_PENDING' as const, total: 2000 },
    { trackId: 't3', title: 'Hujan', reason: 'NO_RIGHTS' as const, total: 1000 },
    { trackId: 't4', title: 'Angin', reason: 'SPLIT_PENDING' as const, total: 300 },
    { trackId: 't5', title: 'Laut', reason: 'SPLIT_PENDING' as const, total: 200 },
  ],
};

describe('notifikasi finance.royalty.held', () => {
  it('pesan menyebut jumlah lagu, periode, alasan, dan menautkan ke Studio', () => {
    const n = royaltyHeldMessage(payload);
    const m = { ...n, ...render(n.template, n.params, 'id', { title: '', body: '' }) };
    expect(m.title).toBe('Royalti 5 lagu ditahan — September 2026');
    expect(m.body).toContain('Rp 12.500 dari "Senja", "Fajar", "Hujan" dan 2 lagu lain');
    expect(m.body).toContain('split hak belum disetujui semua pihak');
    expect(m.body).toContain('registri hak (split) belum diisi');
    const en = render(n.template, n.params, 'en', { title: '', body: '' });
    expect(en.title).toBe('Royalties for 5 tracks held — September 2026');
    expect(en.body).toContain('Rp 12,500 from "Senja", "Fajar", "Hujan" and 2 other tracks');
    expect(en.body).toContain('the rights registry (split) has not been filled in');
    expect(m.link).toBe('/studio/royalty');
    expect(m.category).toBe('payment');
  });

  it('dikirim ke anggota org dengan source event id (idempoten); org tanpa anggota → tanpa notifikasi', async () => {
    const calls: { sql: string; p: any[] }[] = [];
    const f = fakeDb((sql, p) => {
      calls.push({ sql, p });
      if (sql.startsWith('SELECT user_id FROM org_members')) return p[0] === ORG ? [{ user_id: 'u1' }, { user_id: 'u2' }] : [];
      return [];
    });
    const c = consumers({ log: { warn() {}, info() {}, error() {} } } as any)['finance.royalty.held']!;
    await f.db.tx((tx: any) => c({ id: 'evt-1', topic: 'finance.royalty.held', key: ORG, payload } as any, tx));
    const ins = calls.find((x) => /INSERT INTO notifications/i.test(x.sql));
    expect(ins?.p).toContain('evt-1');
    expect(ins?.p.at(-1)).toEqual(['u1', 'u2']);

    calls.length = 0;
    await f.db.tx((tx: any) => c({ id: 'evt-2', topic: 'finance.royalty.held', key: 'x', payload: { ...payload, orgId: 'lain' } } as any, tx));
    expect(calls.some((x) => /INSERT INTO notifications/i.test(x.sql))).toBe(false);
  });
});
