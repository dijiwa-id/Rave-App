import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '@rave/service-kit';

/**
 * Tautan berhenti langganan email per kategori. Token = base64url("<userId>.<category>") + "." + HMAC; tanpa kedaluwarsa
 * (tautan di email lama harus tetap berfungsi) dan tidak membuka data apa pun selain mematikan satu kategori email milik pemiliknya.
 */
export const UNSUB_CATEGORIES = ['booking', 'payment', 'event', 'release', 'system', 'social'] as const;
export type UnsubCategory = (typeof UNSUB_CATEGORIES)[number];

const mac = (payload: string) => createHmac('sha256', config.mediaSigningSecret).update(`unsub:${payload}`).digest('base64url');

export function signUnsubscribe(userId: string, category: string): string {
  const payload = Buffer.from(`${userId}.${category}`).toString('base64url');
  return `${payload}.${mac(payload)}`;
}

export function verifyUnsubscribe(token: unknown): { userId: string; category: UnsubCategory } | null {
  if (typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const a = Buffer.from(mac(payload));
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const [userId, category] = Buffer.from(payload, 'base64url').toString().split('.');
  if (!userId || !(UNSUB_CATEGORIES as readonly string[]).includes(category)) return null;
  return { userId, category: category as UnsubCategory };
}
