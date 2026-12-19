// Dasbor Super Admin (#120 B3): tipe respons + fungsi murni (format "<k", skala heat, legenda, batas peta).
// Tanpa Leaflet/React di sini → mudah diuji dan tidak menambah bobot bundel halaman lain.
import { INSIGHT_RANGES, INSIGHTS_K_MIN, type HeatPoint, type InsightRange, type Series } from '@rave/domain/insights';

export { INSIGHT_RANGES, INSIGHTS_K_MIN };
export type { HeatPoint, InsightRange, Series };

// ---------------- Bentuk respons (kontrak docs/API.md "Dasbor Super Admin") ----------------
export interface KpiDefinition {
  label: 'ACTUAL' | 'ESTIMATED';
  formula: string;
  note?: string;
}
export interface InsightsSummary {
  range: InsightRange;
  generated_at: string;
  partial: string[];
  definitions: { currency: string; common: string; kpis: Record<string, KpiDefinition> };
  /** Semua nilai null bila service sumbernya gagal. */
  kpis: Record<string, number | null>;
  iam: { users: { signups: Series }; active: { series: Series; series_days: number } } | null;
  playback: { streams: { series: Series } } | null;
  finance: { revenue_series: Series } | null;
  ticketing: { tickets_sold: { series: Series } } | null;
}
export interface DemoCell {
  key: string;
  count: number | null;
}
export interface DemoGroup {
  cells: DemoCell[];
  other: number | null;
  fill_rate?: number | null;
}
export interface InsightsDemographics {
  k: number;
  generated_at: string;
  partial: string[];
  iam: {
    users_total: number;
    provinces: { code: string; name: string; count: number }[];
    provinces_other: number | null;
    unknown: number;
    cities: { key: string; label: string; count: number }[];
    cities_other: number | null;
    age: DemoGroup & { fill_rate: number | null };
    gender: DemoGroup & { fill_rate: number | null };
    locale: DemoGroup;
    signup_method: DemoGroup;
    org_types: DemoCell[];
    heat: HeatPoint[];
  } | null;
  ticketing: { event_cities: { key: string; events: number; tickets: number }[]; heat_events: HeatPoint[] } | null;
}
export interface InsightsAnalytics {
  range: InsightRange;
  generated_at: string;
  partial: string[];
  content: {
    top_tracks: { title: string; artist: string; genre: string | null; streams: number }[];
    top_artists: { name: string; streams: number }[];
    top_genres: { genre: string; streams: number }[];
    genre_basis: string;
  } | null;
  checkout: Record<string, { created: number; paid: number; rate: number | null }> | null;
  ticketing: {
    orders: { created: number; paid: number; rate: number | null };
    tickets_by_city: { key: string; tickets: number | null }[];
  } | null;
}

// ---------------- Format ----------------
/** Hitungan agregat: `null` = di bawah ambang k (disembunyikan server) → "<10". Angka lain diformat lokal. */
export function maskedCount(n: number | null | undefined, format: (n: number) => string, k: number = INSIGHTS_K_MIN): string {
  if (n === undefined) return '—';
  return n === null ? `<${k}` : format(n);
}

/** fill_rate 0..1 → "62%"; null (terlalu sedikit untuk ditampilkan) → null. */
export const fillPercent = (r: number | null | undefined): number | null => (r == null || !Number.isFinite(r) ? null : Math.round(Math.min(1, Math.max(0, r)) * 100));

/** Konversi % dari server (sudah persen atau null). */
export const rateText = (r: number | null | undefined): string => (r == null || !Number.isFinite(r) ? '—' : `${Math.round(r * 10) / 10}%`);

/** Kunci kota kanonik → label tampil ("kota bandung" → "Kota Bandung"). Sama dengan `cityLabel` di domain (tanpa memuat kamus). */
export const cityLabel = (canon: string): string => canon.replace(/\b\p{L}/gu, (m) => m.toUpperCase());

/** Deret harian → titik grafik; hanya angka terhingga. */
export const toPoints = (s: Series | null | undefined): { x: string; y: number }[] => (s ?? []).filter((p) => Number.isFinite(p.value)).map((p) => ({ x: p.date, y: p.value }));

// ---------------- Heatmap ----------------
/** Tampilan awal: kotak yang membungkus Indonesia (cocok di 360 px maupun desktop lewat fitBounds). */
export const INDONESIA_BOUNDS: [[number, number], [number, number]] = [[-10.5, 96], [5.5, 140]];
/** Pagar geser (longgar): pengguna tidak "tersesat" jauh dari Indonesia. */
export const PAN_BOUNDS: [[number, number], [number, number]] = [[-30, 75], [25, 165]];
export const MIN_ZOOM = 3;
export const MAX_ZOOM = 11;
/** leaflet.heat meredam intensitas 2^(maxZoom − zoom): nilai ini = zoom tempat titik panas sudah "penuh" (pada MAX_ZOOM titik hampir tak terlihat di zoom negara). */
export const HEAT_FULL_ZOOM = 5;
export const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const OSM_ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';

/** Gradien (stop → warna) untuk heat pengguna & heat acara; dipakai juga oleh legenda agar selalu sama. */
export const HEAT_GRADIENTS = {
  users: { 0.25: '#c9b6e8', 0.5: '#8d4fb0', 0.75: '#d94f6a', 1: '#7a1f3d' },
  events: { 0.25: '#bfe3ec', 0.5: '#1a8fb0', 0.75: '#e0a82e', 1: '#8a5a00' },
} as const satisfies Record<string, Record<number, string>>;

/** Titik valid: lat/lng terhingga di dalam kotak Indonesia (longgar) dan bobot > 0 — data aneh tidak boleh menjatuhkan peta. */
export function validHeat(points: readonly HeatPoint[] | null | undefined): HeatPoint[] {
  return (points ?? []).filter(
    (p) =>
      Number.isFinite(p.lat) && Number.isFinite(p.lng) && Number.isFinite(p.weight) && p.weight > 0 &&
      p.lat >= PAN_BOUNDS[0][0] && p.lat <= PAN_BOUNDS[1][0] && p.lng >= PAN_BOUNDS[0][1] && p.lng <= PAN_BOUNDS[1][1],
  );
}

export const heatMax = (points: readonly HeatPoint[]): number => points.reduce((m, p) => Math.max(m, p.weight), 0);

/**
 * Intensitas 0..1 untuk satu kota. Skala akar kuadrat agar kota kecil (≥ k) tetap terlihat di samping Jakarta;
 * lantai 0.12 supaya titik terkecil tidak hilang. weight/max ≤ 0 → 0.
 */
export function heatIntensity(weight: number, max: number): number {
  if (!(weight > 0) || !(max > 0)) return 0;
  return Math.min(1, Math.max(0.12, Math.sqrt(weight / max)));
}

/** Data siap pakai untuk leaflet.heat: [lat, lng, intensitas]. */
export const toHeatData = (points: readonly HeatPoint[]): [number, number, number][] => {
  const max = heatMax(points);
  return points.map((p) => [p.lat, p.lng, heatIntensity(p.weight, max)]);
};

/** Radius titik panas (px) menurut zoom: makin dekat makin lebar, dibatasi 24–70. */
export const heatRadius = (zoom: number): number => Math.round(Math.min(70, Math.max(24, 24 + (zoom - 3) * 7)));

/** Kotak pembatas titik (+ bantalan), null bila kosong. Untuk fitBounds ke data. */
export function boundsOf(points: readonly HeatPoint[], pad = 0.5): [[number, number], [number, number]] | null {
  if (!points.length) return null;
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const p of points) {
    s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lng); e = Math.max(e, p.lng);
  }
  return [[s - pad, w - pad], [n + pad, e + pad]];
}

/** Legenda: 4 stop skala (bobot nyata, bukan intensitas) dari ambang terkecil sampai maks. Null bila tak ada data. */
export function legendStops(points: readonly HeatPoint[]): { min: number; mid: number; max: number } | null {
  const ws = points.map((p) => p.weight).filter((w) => w > 0);
  if (!ws.length) return null;
  const min = Math.min(...ws);
  const max = Math.max(...ws);
  return { min, mid: Math.round(Math.sqrt(min * max)), max };
}

/** CSS linear-gradient dari definisi gradien (legenda). */
export const gradientCss = (g: Record<number, string>): string =>
  `linear-gradient(90deg, ${Object.entries(g).sort(([a], [b]) => Number(a) - Number(b)).map(([s, c]) => `${c} ${Math.round(Number(s) * 100)}%`).join(', ')})`;

export interface CityRow {
  key: string;
  label: string;
  /** null = di bawah k. */
  count: number | null;
  kind: 'city' | 'other' | 'unknown';
}

/** Baris tabel kota untuk pembaca layar: kota ≥ k (urut menurun) + sisa "lainnya" dan "tak dikenali" bila ada. Label baris sisa diisi UI. */
export function cityRows(cities: readonly { key: string; label: string; count: number }[], other: number | null, unknown: number): CityRow[] {
  const rows: CityRow[] = [...cities].sort((a, b) => b.count - a.count).map((c) => ({ key: c.key, label: c.label, count: c.count, kind: 'city' }));
  if (other === null || other > 0) rows.push({ key: '__other', label: '', count: other, kind: 'other' });
  if (unknown > 0) rows.push({ key: '__unknown', label: '', count: unknown, kind: 'unknown' });
  return rows;
}

/** Sel kelompok (umur/gender/…) dipisah: yang berangka (untuk grafik, urutan server dipertahankan) dan yang disembunyikan (<k). */
export function splitCells(cells: readonly DemoCell[]): { shown: { key: string; count: number }[]; hidden: string[] } {
  const shown: { key: string; count: number }[] = [];
  const hidden: string[] = [];
  for (const c of cells) {
    if (c.count === null) hidden.push(c.key);
    else shown.push({ key: c.key, count: c.count });
  }
  return { shown, hidden };
}

// ---------------- KPI ----------------
const MONEY_KPIS = new Set(['subscription_revenue_net', 'ticket_gmv_gross', 'ticket_refunds', 'ticket_gmv_net', 'ticket_service_fee', 'booking_contracted_value_snapshot']);
/** Uang (rupiah utuh, tanpa ×100 — ADR-0003) atau hitungan. */
export const kpiKind = (key: string): 'money' | 'count' => (MONEY_KPIS.has(key) ? 'money' : 'count');

/** Kunci `definitions.kpis` untuk sebuah KPI (dau/wau/mau berbagi satu definisi). Undefined bila tak ada definisinya. */
export function definitionFor(defs: Record<string, KpiDefinition> | undefined, key: string): KpiDefinition | undefined {
  if (!defs) return undefined;
  return defs[key] ?? (key === 'dau' || key === 'wau' || key === 'mau' ? defs.dau_wau_mau : undefined);
}

/** Nilai KPI siap tampil: null (service gagal) → "—". */
export function kpiText(key: string, v: number | null | undefined, fmtMoney: (n: number) => string, fmtNum: (n: number) => string, none = '—'): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return none;
  return kpiKind(key) === 'money' ? fmtMoney(v) : fmtNum(v);
}
