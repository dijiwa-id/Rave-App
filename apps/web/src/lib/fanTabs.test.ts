import { describe, expect, it } from 'vitest';
import { resolveTab } from '@/components/ui/Tabs';
import { DEFAULT_NOTIFICATION_TAB, DEFAULT_SUBSCRIPTION_SUB, effectiveTicketTab, NOTIFICATION_TABS, SUBSCRIPTION_SUBS } from './fanTabs';

describe('tab halaman fan', () => {
  it('sub-tab Langganan: nilai tak valid/kosong → paket', () => {
    expect(resolveTab('riwayat', SUBSCRIPTION_SUBS, DEFAULT_SUBSCRIPTION_SUB)).toBe('riwayat');
    expect(resolveTab('ngawur', SUBSCRIPTION_SUBS, DEFAULT_SUBSCRIPTION_SUB)).toBe('paket');
    expect(resolveTab(null, SUBSCRIPTION_SUBS, DEFAULT_SUBSCRIPTION_SUB)).toBe('paket');
  });
  it('tab tiket mengikuti param, default aktif', () => {
    expect(effectiveTicketTab('riwayat', null)).toBe('riwayat');
    expect(effectiveTicketTab('x', null)).toBe('aktif');
    expect(effectiveTicketTab(null, '')).toBe('aktif');
  });
  it('?invoice= memaksa tab aktif', () => {
    expect(effectiveTicketTab('riwayat', 'inv_1')).toBe('aktif');
  });
  it('filter notifikasi: nilai sama dengan sebelumnya', () => {
    expect(resolveTab('unread', NOTIFICATION_TABS, DEFAULT_NOTIFICATION_TAB)).toBe('unread');
    expect(resolveTab('zzz', NOTIFICATION_TABS, DEFAULT_NOTIFICATION_TAB)).toBe('all');
  });
});
