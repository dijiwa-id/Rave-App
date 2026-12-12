import { callService } from '@rave/service-kit';

/**
 * Persetujuan `aggregate_sharing` (UU PDP): kota pendengar hanya boleh masuk agregat yang dilihat artis bila pengguna
 * setuju. Tanpa persetujuan (atau IAM tak terjangkau → gagal tertutup) kota dibuang → "Tidak diketahui".
 */
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; v: boolean }>();

export async function aggregateSharingGranted(name: string, userId: string): Promise<boolean> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const r = await callService<{ consents: Record<string, boolean> }>(name, 'iam', `/internal/users/${userId}/consents`).catch(() => undefined);
  if (r === undefined) return false;
  const v = !!r?.consents?.aggregate_sharing;
  if (cache.size > 5000) cache.clear();
  cache.set(userId, { at: Date.now(), v });
  return v;
}

/** Kota yang boleh dicatat untuk agregat: kota pengguna bila ada persetujuan, selain itu null. */
export async function sharedCity(name: string, userId: string | null | undefined, city: string | null | undefined): Promise<string | null> {
  if (!city || !userId) return null;
  return (await aggregateSharingGranted(name, userId)) ? city : null;
}
