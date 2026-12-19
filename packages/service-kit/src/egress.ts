import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { config } from './config.js';

/**
 * Pagar SSRF untuk URL relay keluar yang diatur admin (webhook email/WhatsApp BSP). Di produksi, host loopback, jaringan privat,
 * link-local, dan endpoint metadata cloud ditolak — saat disimpan (literal) dan saat dikirim (hasil resolusi DNS, mencegah DNS rebinding
 * sederhana). Di development dibiarkan (relay lokal untuk e2e).
 */

const V4_PRIVATE: [number, number][] = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 CGNAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // 169.254/16 link-local + metadata
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved + broadcast
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
}

export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const n = v4ToInt(ip);
    return V4_PRIVATE.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
  }
  if (v === 6) {
    const l = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (mapped) return isPrivateIp(mapped[1]!);
    return l === '::' || l === '::1' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return false;
}

const hostOf = (url: string) => new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();

/** Nama host yang pasti internal, tanpa perlu DNS. */
const isInternalName = (h: string) => h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || !h.includes('.') && isIP(h) === 0;

/** Pesan galat bila URL tidak boleh dipakai di produksi; null = boleh. Sinkron (literal saja). */
export function relayUrlProblem(url: string, enforce = !config.isDev): string | null {
  if (!enforce) return null;
  let h: string;
  try {
    h = hostOf(url);
  } catch {
    return 'URL tidak valid';
  }
  if (isIP(h) ? isPrivateIp(h) : isInternalName(h)) return 'Host relay tidak boleh alamat internal/privat (loopback, jaringan privat, link-local, metadata)';
  return null;
}

/** Saat kirim: tolak bila nama host me-resolve ke alamat privat. Melempar Error (pemanggil membungkus sebagai galat permanen). */
export async function assertPublicRelay(url: string, enforce = !config.isDev): Promise<void> {
  if (!enforce) return;
  const bad = relayUrlProblem(url, true);
  if (bad) throw new Error(bad);
  const h = hostOf(url);
  if (isIP(h)) return;
  let addrs: { address: string }[];
  try {
    addrs = await lookup(h, { all: true });
  } catch (e: any) {
    throw new Error(`host relay tidak ter-resolve: ${e?.code ?? e?.message ?? e}`);
  }
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('Host relay me-resolve ke alamat internal/privat');
}
