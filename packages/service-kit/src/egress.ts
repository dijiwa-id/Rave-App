import { lookup } from 'node:dns/promises';
import { lookup as nodeLookup } from 'node:dns';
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

/** IPv6 → 8 kelompok 16-bit (menerima bentuk singkat `::` dan akhiran IPv4 bertitik). null = bukan IPv6 valid. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    if (isIP(dotted[1]!) !== 4) return null;
    const n = v4ToInt(dotted[1]!);
    s = s.slice(0, -dotted[1]!.length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (h: string) => (h ? h.split(':').map((x) => parseInt(x, 16)) : []);
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 0 : fill !== 0) return null;
  const g = [...head, ...Array(Math.max(0, fill)).fill(0), ...tail];
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : null;
}
const v4Of = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;

export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const n = v4ToInt(ip);
    return V4_PRIVATE.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
  }
  if (v === 6) {
    const g = v6Groups(ip);
    if (!g) return true; // tak bisa diurai → tolak (gagal-tertutup)
    const zero = (a: number, b: number) => g.slice(a, b).every((x) => x === 0);
    // IPv4 tersemat: mapped ::ffff:a.b.c.d (termasuk bentuk hex ::ffff:7f00:1), SIIT ::ffff:0:a.b.c.d, NAT64 64:ff9b::/96 → nilai IPv4-nya.
    if (zero(0, 5) && g[5] === 0xffff) return isPrivateIp(v4Of(g[6]!, g[7]!));
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return isPrivateIp(v4Of(g[6]!, g[7]!));
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateIp(v4Of(g[6]!, g[7]!));
    if (g[0] === 0x2002) return isPrivateIp(v4Of(g[1]!, g[2]!)); // 6to4
    if (zero(0, 6)) return true; // ::, ::1, IPv4-compatible usang ::a.b.c.d
    const top = g[0]!;
    return (
      (top & 0xfe00) === 0xfc00 || // fc00::/7 ULA
      (top & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (top & 0xffc0) === 0xfec0 || // fec0::/10 site-local (usang)
      (top & 0xff00) === 0xff00 || // multicast
      (top === 0x2001 && g[1] === 0) || // Teredo 2001::/32 (IPv4 tersamar)
      (top === 0x2001 && g[1] === 0xdb8) || // dokumentasi
      (top === 0x100 && zero(1, 4)) // discard 100::/64
    );
  }
  return false;
}

/**
 * `lookup` untuk http(s).request yang MENOLAK hasil resolusi privat — dipakai saat koneksi sesungguhnya sehingga cek DNS dan alamat
 * yang dihubungi adalah hasil resolusi yang sama (menutup DNS rebinding/TOCTOU antara `assertPublicRelay` dan koneksi).
 */
export function guardedLookup(hostname: string, options: any, callback: (...a: any[]) => void): void {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? {} : options ?? {};
  nodeLookup(hostname, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = addrs as unknown as { address: string; family: number }[];
    if (!list.length || list.some((a) => isPrivateIp(a.address))) {
      const e: NodeJS.ErrnoException = new Error('host me-resolve ke alamat internal/privat');
      e.code = 'EPRIVATEADDR';
      return cb(e);
    }
    if (opts.all) cb(null, list);
    else cb(null, list[0]!.address, list[0]!.family);
  });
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
