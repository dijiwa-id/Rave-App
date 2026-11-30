/**
 * Normalisasi rider teknis EPK. Kolom `rider` di API berupa JSON bebas (`Record<string, unknown>`),
 * dan data lama/impor bisa berisi string di tempat yang seharusnya array (mis. `backline: "Drum kit"`).
 * Semua pemakai (editor Studio & tampilan EPK publik) wajib lewat helper ini agar `.map` tidak crash.
 */

export interface RiderBackline {
  item: string;
  spec: string;
  substitutable: boolean;
}
export interface RiderInput {
  ch: number;
  source: string;
  mic: string;
}
export interface RiderPersonnel {
  performers: number;
  crew: number;
  total_travel: number;
}
export interface RiderStage {
  min_width_m: number;
  min_depth_m: number;
  riser: string[];
}
export interface RiderPa {
  min_spl_db: number;
  foh_console: string[];
}
export interface RiderMonitors {
  wedges: number;
  iem_channels: number;
}
export interface RiderHospitality {
  green_room: boolean;
  meals: number;
  hotel_rooms: number;
  transport: string;
}

/** Rider hasil normalisasi: daftar selalu array; blok objek hanya ada bila ada di sumber. */
export interface Rider {
  personnel?: RiderPersonnel;
  stage?: RiderStage;
  pa_system?: RiderPa;
  monitors?: RiderMonitors;
  backline: RiderBackline[];
  input_list: RiderInput[];
  soundcheck_minutes?: number;
  hospitality?: RiderHospitality;
}

/** Rider lengkap untuk editor (semua blok terisi). */
export type FullRider = Required<Rider>;

export const DEFAULT_RIDER: FullRider = {
  personnel: { performers: 4, crew: 2, total_travel: 6 },
  stage: { min_width_m: 6, min_depth_m: 4, riser: [] },
  pa_system: { min_spl_db: 100, foh_console: ['Yamaha CL5', 'setara'] },
  monitors: { wedges: 4, iem_channels: 0 },
  backline: [],
  input_list: [],
  soundcheck_minutes: 45,
  hospitality: { green_room: true, meals: 6, hotel_rooms: 0, transport: '' },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const numOr = (v: unknown, fallback: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
};

/** Array apa adanya; string non-kosong → [string]; selain itu → []. */
export function toList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.trim() ? [v.trim()] : [];
  return [];
}

/** Daftar teks (riser, konsol FOH): string → [string], elemen non-teks dibuang. */
export function toStringList(v: unknown): string[] {
  return toList(v)
    .map((x) => str(x).trim())
    .filter(Boolean);
}

function toBackline(v: unknown): RiderBackline[] {
  return toList(v).flatMap((x): RiderBackline[] => {
    if (typeof x === 'string') return x.trim() ? [{ item: x.trim(), spec: '', substitutable: false }] : [];
    if (isObj(x)) return [{ item: str(x.item), spec: str(x.spec), substitutable: x.substitutable === true }];
    return [];
  });
}

function toInputList(v: unknown): RiderInput[] {
  return toList(v).flatMap((x, i): RiderInput[] => {
    if (typeof x === 'string') return x.trim() ? [{ ch: i + 1, source: x.trim(), mic: '' }] : [];
    if (isObj(x)) return [{ ch: numOr(x.ch, i + 1), source: str(x.source), mic: str(x.mic) }];
    return [];
  });
}

function parseRaw(raw: unknown): Obj {
  if (isObj(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const v = JSON.parse(raw);
      return isObj(v) ? v : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Normalisasi rider mentah dari API. Tidak pernah melempar; bentuk tak dikenal → dibuang. */
export function normalizeRider(raw: unknown): Rider {
  const r = parseRaw(raw);
  const out: Rider = { backline: toBackline(r.backline), input_list: toInputList(r.input_list) };
  if (isObj(r.personnel)) {
    const p = r.personnel;
    out.personnel = { performers: numOr(p.performers, 0), crew: numOr(p.crew, 0), total_travel: numOr(p.total_travel, 0) };
  }
  if (isObj(r.stage)) {
    const s = r.stage;
    out.stage = { min_width_m: numOr(s.min_width_m, 0), min_depth_m: numOr(s.min_depth_m, 0), riser: toStringList(s.riser) };
  }
  if (isObj(r.pa_system)) {
    out.pa_system = { min_spl_db: numOr(r.pa_system.min_spl_db, 0), foh_console: toStringList(r.pa_system.foh_console) };
  }
  if (isObj(r.monitors)) {
    out.monitors = { wedges: numOr(r.monitors.wedges, 0), iem_channels: numOr(r.monitors.iem_channels, 0) };
  }
  if (r.soundcheck_minutes != null) {
    const n = numOr(r.soundcheck_minutes, 0);
    if (n > 0) out.soundcheck_minutes = n;
  }
  if (isObj(r.hospitality)) {
    const h = r.hospitality;
    out.hospitality = {
      green_room: h.green_room === true,
      meals: numOr(h.meals, 0),
      hotel_rooms: numOr(h.hotel_rooms, 0),
      transport: str(h.transport),
    };
  }
  return out;
}

const KNOWN = new Set(Object.keys(DEFAULT_RIDER));

/**
 * Rider untuk editor: hasil normalisasi dilengkapi nilai bawaan per blok (tidak ada input tak terkontrol).
 * Kunci lain yang tidak dikenal editor (mis. `sound` dari impor lama) dipertahankan agar tidak hilang saat disimpan.
 */
export function riderForEditor(raw: unknown): FullRider {
  const n = normalizeRider(raw);
  const d = DEFAULT_RIDER;
  const extras = Object.fromEntries(Object.entries(parseRaw(raw)).filter(([k]) => !KNOWN.has(k)));
  return {
    ...extras,
    personnel: n.personnel ?? { ...d.personnel },
    stage: n.stage ?? { ...d.stage, riser: [...d.stage.riser] },
    pa_system: n.pa_system ?? { ...d.pa_system, foh_console: [...d.pa_system.foh_console] },
    monitors: n.monitors ?? { ...d.monitors },
    backline: n.backline,
    input_list: n.input_list,
    soundcheck_minutes: n.soundcheck_minutes ?? d.soundcheck_minutes,
    hospitality: n.hospitality ?? { ...d.hospitality },
  };
}

/** True bila rider tidak berisi apa pun yang layak ditampilkan. */
export function isRiderEmpty(r: Rider): boolean {
  return (
    !r.personnel &&
    !r.stage &&
    !r.pa_system &&
    !r.monitors &&
    !r.hospitality &&
    r.soundcheck_minutes == null &&
    r.backline.length === 0 &&
    r.input_list.length === 0
  );
}
