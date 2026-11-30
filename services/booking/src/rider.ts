import { z } from '@rave/service-kit';

/**
 * Rider teknis & hospitality di EPK (bentuk yang dipakai Studio `EpkEditor` dan `EpkView`).
 *
 * - `riderSchema`: validasi ketat saat PUT EPK — daftar harus array (bukan string), angka harus angka.
 * - `normalizeRider`: dipakai saat MEMBACA data lama yang tersimpan sebelum skema ini ada (dulu `record<unknown>`):
 *   string → [string] / [{ item }], angka berupa teks → angka, bentuk rusak dibuang — klien tidak pernah menerima
 *   `backline: "…"` yang membuat `.map()` gagal.
 */

const count = (max: number) => z.number().int().min(0).max(max).nullable().optional();
const meters = z.number().min(0).max(200).nullable().optional();
const text = (max: number) => z.string().trim().max(max);
const list = z.array(text(120)).max(30);

const backlineItem = z.object({
  item: text(120),
  spec: text(300).default(''),
  substitutable: z.boolean().default(true),
});
const inputRow = z.object({
  ch: z.number().int().min(1).max(256),
  source: text(120).default(''),
  mic: text(120).default(''),
});

export const riderSchema = z.object({
  personnel: z.object({ performers: count(500), crew: count(500), total_travel: count(1000) }).optional(),
  stage: z.object({ min_width_m: meters, min_depth_m: meters, riser: list.optional() }).optional(),
  pa_system: z.object({ min_spl_db: z.number().min(0).max(200).nullable().optional(), foh_console: list.optional() }).optional(),
  monitors: z.object({ wedges: count(100), iem_channels: count(256) }).optional(),
  // Baris kosong dari editor (tombol "tambah" tanpa diisi) dibuang, bukan ditolak.
  backline: z
    .array(backlineItem)
    .max(60)
    .transform((a) => a.filter((b) => b.item !== ''))
    .optional(),
  input_list: z.array(inputRow).max(128).optional(),
  soundcheck_minutes: count(600),
  hospitality: z
    .object({ green_room: z.boolean().optional(), meals: count(500), hotel_rooms: count(500), transport: text(200).optional() })
    .optional(),
});
export type Rider = z.infer<typeof riderSchema>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const toNum = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const toStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined);
/** string → [string]; array → elemen string saja; lainnya → undefined. */
const toList = (v: unknown): string[] | undefined => {
  if (typeof v === 'string') return v.trim() ? [v.trim()] : [];
  if (Array.isArray(v)) return v.map(toStr).filter((s): s is string => !!s && !!s.trim());
  return undefined;
};
const pick = <T>(o: Record<string, unknown>, keys: string[], fn: (v: unknown) => T | undefined) => {
  const out: Record<string, T> = {};
  for (const k of keys) {
    const v = fn(o[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
};
const sub = <T>(v: unknown, build: (o: Record<string, unknown>) => T) => (isObj(v) ? build(v) : undefined);

/** Normalisasi rider tersimpan (data lama/longgar) ke bentuk `Rider`. Tidak pernah melempar. */
export function normalizeRider(raw: unknown): Rider {
  if (!isObj(raw)) return {};
  const r = raw;
  const out: Record<string, unknown> = {
    personnel: sub(r.personnel, (o) => pick(o, ['performers', 'crew', 'total_travel'], toNum)),
    stage: sub(r.stage, (o) => ({ ...pick(o, ['min_width_m', 'min_depth_m'], toNum), ...pick(o, ['riser'], toList) })),
    pa_system: sub(r.pa_system, (o) => ({ ...pick(o, ['min_spl_db'], toNum), ...pick(o, ['foh_console'], toList) })),
    monitors: sub(r.monitors, (o) => pick(o, ['wedges', 'iem_channels'], toNum)),
    soundcheck_minutes: toNum(r.soundcheck_minutes),
    hospitality: sub(r.hospitality, (o) => ({
      ...pick(o, ['meals', 'hotel_rooms'], toNum),
      ...(typeof o.green_room === 'boolean' ? { green_room: o.green_room } : {}),
      ...pick(o, ['transport'], toStr),
    })),
  };
  if (r.backline !== undefined) {
    const items = typeof r.backline === 'string' ? [r.backline] : Array.isArray(r.backline) ? r.backline : [];
    out.backline = items
      .map((b) =>
        typeof b === 'string'
          ? { item: b.trim(), spec: '', substitutable: true }
          : isObj(b)
            ? { item: toStr(b.item)?.trim() ?? '', spec: toStr(b.spec) ?? '', substitutable: typeof b.substitutable === 'boolean' ? b.substitutable : true }
            : null,
      )
      .filter((b): b is { item: string; spec: string; substitutable: boolean } => !!b && b.item !== '');
  }
  if (r.input_list !== undefined) {
    const rows = typeof r.input_list === 'string' ? [r.input_list] : Array.isArray(r.input_list) ? r.input_list : [];
    out.input_list = rows
      .map((x, i) =>
        typeof x === 'string'
          ? { ch: i + 1, source: x.trim(), mic: '' }
          : isObj(x)
            ? { ch: Math.trunc(toNum(x.ch) ?? i + 1) || i + 1, source: toStr(x.source) ?? '', mic: toStr(x.mic) ?? '' }
            : null,
      )
      .filter((x): x is { ch: number; source: string; mic: string } => !!x);
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as Rider;
}
