// Template tak dikenal → tidak ada baris notifikasi/fanout yang disimpan (bukan baris judul/isi kosong).
import { describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@rave/service-kit/testing';
import { notifyFollowers, notifyUsers } from './notify.js';

const bad = { category: 'payment', template: 'pro.TIDAK_ADA', params: {} } as any;
const good = { category: 'payment', template: 'pro.renewal_due', params: { plan: 'x', amount: 1, periodEnd: null, dueAt: null } } as any;

describe('guard template notifikasi', () => {
  it('notifyUsers/notifyFollowers: template tak dikenal → tanpa query, log warn', async () => {
    const calls: string[] = [];
    const f = fakeDb((sql) => (calls.push(sql), []));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await f.db.tx(async (tx: any) => {
      await notifyUsers(tx, ['0190a000-0000-7000-8000-00000000a001'], 'e1', bad);
      await notifyFollowers(tx, { artistIds: ['a1'] }, 'e2', bad);
    });
    expect(calls.some((s) => /INSERT INTO (notifications|fanout_jobs)/.test(s))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    await f.db.tx((tx: any) => notifyUsers(tx, ['0190a000-0000-7000-8000-00000000a001'], 'e3', good));
    expect(calls.some((s) => /INSERT INTO notifications/.test(s))).toBe(true);
    warn.mockRestore();
  });
});
