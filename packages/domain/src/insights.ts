// Dasbor Super Admin (#120): kontrak agregat `/internal/insights/*` tiap service + helper bersama.
// Semua angka agregat; TIDAK ADA id/email/nama/telepon orang di bentuk mana pun di bawah ini.

export const INSIGHT_RANGES = ['7d', '30d', '90d'] as const;
export type InsightRange = (typeof INSIGHT_RANGES)[number];
export const rangeDays = (r: InsightRange): number => ({ '7d': 7, '30d': 30, '90d': 90 })[r];

/**
 * Ambang k-anonimitas demografi INTERNAL Super Admin: sel (provinsi/kota/umur/gender/…) dengan jumlah < k digabung ke "Lainnya".
 * Sengaja terpisah dari `K_ANONYMITY_MIN` (=50, agregat yang dilihat artis/B2B). Ubah di sini bila pemilik menetapkan nilai lain.
 */
export const INSIGHTS_K_MIN = 10;

/** Batas waktu kueri domain tiap permintaan insight (ms) — kueri agregat liar tidak boleh menahan koneksi pool. */
export const INSIGHTS_STATEMENT_TIMEOUT_MS = 5000;
/** Batas panggilan platform → service (ms) dan umur cache (ms). */
export const INSIGHTS_FETCH_TIMEOUT_MS = 3000;
export const INSIGHTS_CACHE_TTL_MS = 10 * 60_000;
/** Cache negatif: bagian yang gagal tidak dicoba ulang selama ini. */
export const INSIGHTS_NEGATIVE_TTL_MS = 20_000;

export interface Cell {
  key: string;
  count: number;
}

/** Sel dengan count ≥ k dipertahankan (urut menurun); sisanya dijumlahkan ke `other`. */
export function foldSmallCells<T extends { count: number }>(cells: T[], k: number = INSIGHTS_K_MIN): { kept: T[]; other: number } {
  const kept: T[] = [];
  let other = 0;
  for (const c of cells) {
    if (c.count >= k) kept.push(c);
    else other += c.count;
  }
  kept.sort((a, b) => b.count - a.count);
  return { kept, other };
}

/** Pembulatan kelipatan 5 untuk `unknown`/`*_other` (menyulitkan pengurangan total − sel); hasil tetap ≥ k bila x > 0. */
export function roundNoise(x: number, k: number = INSIGHTS_K_MIN): number {
  if (x <= 0) return 0;
  const r = Math.round(x / 5) * 5;
  return r >= k ? r : Math.ceil(k / 5) * 5;
}

/** Hitungan 0 atau ≥ k; 0 < x < k → null (klien menampilkan "< k"). */
export const nullIfSmall = (x: number, k: number = INSIGHTS_K_MIN): number | null => (x > 0 && x < k ? null : x);

/**
 * Suppresi sel kecil BESERTA komplemennya. Sel < k dan `unknown` kecil digabung; setiap nilai yang terlihat sebagai residu
 * (`other`, `unknown`) adalah 0 atau ≥ k, sehingga tidak dapat dikurangkan dari total untuk menyingkap sel kecil:
 * - 0 < unknown < k → dilebur ke `other` (unknown = 0);
 * - 0 < other < k → sel terlihat terkecil dilebur ke `other` sampai ≥ k; bila seluruh data pun < k → `other = null`.
 * `other`/`unknown` yang tampil dibulatkan ke kelipatan 5 (tetap ≥ k).
 */
export function suppressGroup<T extends { count: number }>(cells: T[], unknown = 0, k: number = INSIGHTS_K_MIN): { kept: T[]; other: number | null; unknown: number } {
  const { kept, other: small } = foldSmallCells(cells, k);
  let other = small;
  let u = unknown;
  if (u > 0 && u < k) {
    other += u;
    u = 0;
  }
  while (other > 0 && other < k && kept.length) other += kept.pop()!.count; // kept urut menurun → pop = terkecil
  if (other > 0 && other < k) return { kept, other: null, unknown: roundNoise(u, k) };
  return { kept, other: roundNoise(other, k), unknown: roundNoise(u, k) };
}

/**
 * Peta {kunci → hitungan} yang merupakan rincian dari satu total (total tetap pasti): nilai 0 < x < k jadi `null`; bila jumlah yang
 * tersembunyi masih < k (mis. tepat satu sel null → total − sel terlihat membuka angkanya), sel terlihat terkecil ikut disembunyikan
 * sampai jumlah tersembunyi ≥ k. Mengembalikan juga daftar kunci tersembunyi.
 */
export function hideSmallRecord(rec: Record<string, number>, k: number = INSIGHTS_K_MIN): { values: Record<string, number | null>; hidden: string[] } {
  const hidden = Object.keys(rec).filter((key) => rec[key]! > 0 && rec[key]! < k);
  let sum = hidden.reduce((a, key) => a + rec[key]!, 0);
  if (sum > 0 && sum < k) {
    const visible = Object.keys(rec).filter((key) => rec[key]! >= k).sort((a, b) => rec[a]! - rec[b]!);
    for (const key of visible) {
      if (sum >= k) break;
      hidden.push(key);
      sum += rec[key]!;
    }
  }
  const hide = new Set(hidden);
  return { values: Object.fromEntries(Object.entries(rec).map(([key, v]) => [key, hide.has(key) ? null : v])), hidden };
}

/** fill_rate (2 desimal) hanya bila jumlah terisi maupun komplemennya 0 atau ≥ k — selain itu null. */
export function fillRate(filled: number, total: number, k: number = INSIGHTS_K_MIN): number | null {
  if (total <= 0) return null;
  if ((filled > 0 && filled < k) || (total - filled > 0 && total - filled < k)) return null;
  return Math.round((filled * 100) / total) / 100;
}

/** Tipe minimal yang dibutuhkan agar domain tidak bergantung pada `pg`. */
interface TimedDb {
  tx<T>(fn: (c: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }) => Promise<T>): Promise<T>;
}

/**
 * Menjalankan kueri baca dalam satu transaksi READ ONLY dengan `statement_timeout` lokal (default 5 dtk).
 * `q(sql, params)` mengembalikan baris. Melewati batas → galat Postgres 57014 (dipetakan platform menjadi bagian `partial`).
 */
export async function insightQueries<T>(
  db: TimedDb,
  fn: (q: (sql: string, params?: unknown[]) => Promise<any[]>) => Promise<T>,
  timeoutMs: number = INSIGHTS_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  return db.tx(async (c) => {
    await c.query('SET TRANSACTION READ ONLY');
    await c.query(`SELECT set_config('statement_timeout', $1, true)`, [String(Math.max(100, Math.floor(timeoutMs)))]);
    return fn(async (sql, params) => (await c.query(sql, params)).rows);
  });
}

/** Deret harian (WIB) terisi nol — sama dengan `fillDaily` laporan, tetapi jumlah hari bebas. */
export function fillDays(rows: { date: string | Date; value: number | string }[], days: number, now: number = Date.now()): { date: string; value: number }[] {
  const by = new Map(rows.map((r) => [typeof r.date === 'string' ? r.date.slice(0, 10) : r.date.toISOString().slice(0, 10), Number(r.value) || 0]));
  const out: { date: string; value: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now + 7 * 3600_000 - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ date: d, value: by.get(d) ?? 0 });
  }
  return out;
}

export type Series = { date: string; value: number }[];

// ---------------- Ringkasan (B1) ----------------
export interface IamSummary {
  users: { total: number; new_in_range: number; /** null = < k (disembunyikan) */ by_role: Record<string, number | null>; signups: Series };
  active: { dau: number; wau: number; mau: number; series: Series; series_days: number };
  premium: { active: number; by_type: Record<string, number | null> };
  pro_orgs_active: number;
  queues: { kyc_pending: number };
}
export interface PlaybackSummary {
  listeners_mau: number;
  streams: { in_range: number; series: Series };
}
export interface FinanceSummary {
  currency: 'IDR';
  /** Pendapatan langganan: Premium = Σ dpp, Pro = Σ (total − ppn) pesanan PAID dalam rentang (sama dgn laporan Premium/Pro). */
  subscription_revenue_net: number;
  premium_net: number;
  pro_net: number;
  /** Tagihan langganan termasuk PPN (total). */
  subscription_billed_gross: number;
  revenue_series: Series;
  active: { premium: number; pro: number };
  /** Invoice PAID dalam rentang per tujuan (kotor = amount; fee = fee_amount platform). SUBSCRIPTION dikecualikan (sudah di atas). */
  invoices_paid: Record<string, { count: number; gross: number; fee: number }>;
  platform_fees: number;
  /** Tiket (ACTUAL, basis kas): refund COMPLETED dalam rentang (tanggal refund) & fee layanan platform neto refund fee. */
  ticket: { refunds: number; refunds_count: number; service_fee_gross: number; service_fee_refunded: number; service_fee: number };
}
export interface TicketingSummary {
  tickets_sold: { in_range: number; series: Series };
  gmv_gross: { in_range: number };
  events: { upcoming: number; published: number };
}
export interface CatalogSummary {
  artists: number;
  tracks_live: number;
  releases_new_in_range: number;
  queues: { releases_in_review: number };
}
export interface BookingSummary {
  bookings: { created_in_range: number; active: number; settled: number };
  /** Snapshot (bukan per rentang, bukan uang masuk): Σ agreed_fee booking yang sudah terkunci. */
  booking_contracted_value_snapshot: number;
  queues: { disputes_open: number; disputes_escalated: number };
}

// ---------------- Demografi (B2) ----------------
export interface DemoCell {
  key: string;
  /** null = < k (disembunyikan; tampilkan "< k"). */
  count: number | null;
  below_k?: true;
}
/** `other`: 0 atau ≥ k, dibulatkan kelipatan 5; null = seluruh data < k. */
export interface DemoGroup {
  cells: DemoCell[];
  other: number | null;
}
export interface IamDemographics {
  k: number;
  users_total: number;
  provinces: { code: string; name: string; count: number }[];
  provinces_other: number | null;
  /** Kota kosong/tak dikenali; 0 atau ≥ k, kelipatan 5. */
  unknown: number;
  /** Kunci = nama kanonik kamus (geo-id.ts), bukan teks pengguna. */
  cities: { key: string; label: string; count: number }[];
  cities_other: number | null;
  /** fill_rate null bila terisi/komplemen < k. */
  age: DemoGroup & { fill_rate: number | null };
  gender: DemoGroup & { fill_rate: number | null };
  locale: DemoGroup;
  signup_method: DemoGroup;
  /** count null = < k. */
  org_types: DemoCell[];
  /** Titik heatmap: pusat KOTA (kamus statis, 2 desimal), weight = jumlah pengguna; hanya titik ≥ k. Bukan geolokasi pengguna. */
  heat: HeatPoint[];
}
export interface HeatPoint {
  lat: number;
  lng: number;
  weight: number;
  label: string;
}
export interface TicketingDemographics {
  event_cities: { key: string; events: number; tickets: number }[];
  /** Titik heatmap kota acara (weight = tiket terjual non-refund); atribut acara publik → tanpa ambang k. */
  heat_events: HeatPoint[];
}

// ---------------- Analitik (B2) ----------------
export interface PlaybackAnalytics {
  top_tracks: { track_id: string; streams: number }[];
  top_artists: { artist_id: string; streams: number }[];
}
export interface CatalogEntities {
  tracks: { id: string; title: string; artist_name: string; genre: string | null }[];
  artists: { id: string; name: string }[];
}
export interface FinanceAnalytics {
  /** Konversi checkout per tujuan: invoice dibuat vs dibayar dalam rentang. */
  checkout: Record<string, { created: number; paid: number; rate: number | null }>;
}
export interface TicketingAnalytics {
  orders: { created: number; paid: number; rate: number | null };
  /** tickets null = < k. */
  tickets_by_city: { key: string; tickets: number | null; below_k?: true }[];
}
