/**
 * Tab halaman fan (#117 T5b): nilai valid + aturan khusus. Fungsi murni (diuji).
 */
import { resolveTab } from '@/components/ui/Tabs';

/** Sub-tab Langganan di Pengaturan: `?tab=langganan&sub=paket|riwayat` (param `sub` tak bentrok dengan `tab`). */
export const SUBSCRIPTION_SUBS = ['paket', 'riwayat'] as const;
export type SubscriptionSub = (typeof SUBSCRIPTION_SUBS)[number];
export const DEFAULT_SUBSCRIPTION_SUB: SubscriptionSub = 'paket';

/** Tab Tiket saya: `?tab=aktif|riwayat`. */
export const TICKET_TABS = ['aktif', 'riwayat'] as const;
export type TicketTab = (typeof TICKET_TABS)[number];
export const DEFAULT_TICKET_TAB: TicketTab = 'aktif';

/** Filter Notifikasi: `?tab=all|unread`.. */
export const NOTIFICATION_TABS = ['all', 'unread'] as const;
export type NotificationTab = (typeof NOTIFICATION_TABS)[number];
export const DEFAULT_NOTIFICATION_TAB: NotificationTab = 'all';

/** Tab tiket efektif: bila ada `?invoice=` (kembali dari bayar) selalu `aktif` agar banner sinkron & tiket baru terlihat. */
export function effectiveTicketTab(raw: string | null | undefined, invoice: string | null | undefined): TicketTab {
  if (invoice) return 'aktif';
  return resolveTab(raw, TICKET_TABS, DEFAULT_TICKET_TAB);
}
