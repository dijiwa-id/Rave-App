// #11 (B6) + #79: notifikasi eskalasi sengketa ke kedua pihak (dana tetap ditahan, idempoten per event) dan ke admin
// pemegang izin dispute.resolve (daftar terkini dari IAM; bahasa dirender saat dibaca).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@rave/service-kit/testing';
import { consumers } from './consumers.js';

const payload = { bookingId: 'b1', disputeId: 'd1', ageDays: 15, byParty: 'promotor', artistId: 'art-1', promotorOrgId: 'org-promotor', eventName: 'Pensi Uji' };

function run(admins: { user_id: string; locale: 'id' | 'en' | null }[] | 'down') {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    if (admins === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ data: admins }), { status: 200 });
  });
  const calls: { sql: string; p: any[] }[] = [];
  const f = fakeDb((sql, p) => {
    calls.push({ sql, p });
    if (/FROM org_members/i.test(sql)) return p[0] === 'org-promotor' ? [{ user_id: 'u-promotor' }] : [{ user_id: 'u-artis' }];
    return [];
  });
  const c = consumers({ log: { warn() {}, info() {}, error() {} } } as any)['booking.dispute.escalated']!;
  const done = f.db.tx((tx: any) => c({ id: 'evt-9', topic: 'booking.dispute.escalated', key: 'b1', payload } as any, tx));
  return { done, urls, ins: () => calls.filter((x) => /INSERT INTO notifications/i.test(x.sql)) };
}

describe('notifikasi booking.dispute.escalated', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ke sisi artis & promotor, kategori booking, menyebut dana tetap ditahan tanpa refund/pencairan otomatis', async () => {
    const r = run([]);
    await r.done;
    const ins = r.ins();
    expect(ins.length).toBe(2);
    for (const i of ins) {
      expect(i.p).toContain('evt-9');
      expect(i.p).toContain('booking');
      expect(i.p.join(' ')).toMatch(/dieskalasi ke mediator RAVE/);
      expect(i.p.join(' ')).toMatch(/Dana tetap aman ditahan/);
    }
    expect(ins.flatMap((i) => i.p.at(-1))).toEqual(expect.arrayContaining(['u-promotor', 'u-artis']));
  });

  it('admin dispute.resolve diberi tahu satu kali (template, bahasa dirender saat dibaca), tautan ke Dispute Center (#79/#69)', async () => {
    const r = run([
      { user_id: 'adm-id', locale: 'id' },
      { user_id: 'adm-null', locale: null },
      { user_id: 'adm-en', locale: 'en' },
    ]);
    await r.done;
    expect(r.urls.some((u) => u.includes('/internal/admins?permission=dispute.resolve'))).toBe(true);
    const admin = r.ins().filter((i) => i.p.includes('/admin/disputes'));
    expect(admin.length).toBe(1);
    expect(admin[0].p).toContain('dispute.escalated_admin');
    expect(admin[0].p.at(-1)).toEqual(['adm-id', 'adm-null', 'adm-en']);
    expect(admin[0].p.join(' ')).toMatch(/butuh putusan mediator/); // title tersimpan = render 'id'
    const parties = r.ins().filter((i) => !i.p.includes('/admin/disputes'));
    for (const i of parties) expect(i.p).toContain('dispute.escalated');
  });

  it('IAM tidak terjangkau → consumer gagal agar diulang (dedupe per user+event mencegah notifikasi ganda)', async () => {
    const r = run('down');
    await expect(r.done).rejects.toBeTruthy();
  });
});
