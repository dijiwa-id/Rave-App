import { BRANDING_PUBLIC_PREFIX, type PartnerEntry, type SettingDef } from '@rave/domain/settings';
import { dict, localeTag } from '@/lib/i18n';

/** Tampilan ringkas nilai (riwayat, default, modal konfirmasi). */
export function fmtSetting(v: unknown, def?: SettingDef): string {
  if (v === undefined || v === null) return "—";
  const t = dict("admin").settings.value;
  if (typeof v === "boolean") return v ? t.on : t.off;
  if (def?.type === "partners" && Array.isArray(v))
    return v.length
      ? (v as PartnerEntry[])
          .map((p) => p.name + (p.logo ? "" : t.noLogo))
          .join(", ")
      : t.emptyPartners;
  if (Array.isArray(v)) return v.length ? v.join(", ") : t.empty;
  if (def?.type === "enum")
    return def.options?.find((o) => o.value === v)?.label ?? String(v);
  if (typeof v === "number")
    return `${v.toLocaleString(localeTag())}${def?.unit ? " " + def.unit : ""}`;
  if (def?.type === "image" && typeof v === "string")
    return v === "" ? t.defaultImage : v.replace(BRANDING_PUBLIC_PREFIX, "");
  if (typeof v === "string") return v === "" ? t.empty : v;
  // Objek besar (mis. konten landing) diringkas — detail lengkap ada di panel Detail riwayat.
  if (typeof v === "object")
    return dict("admin").settings.objectSummary(
      Object.keys(v as object).length,
    );
  return String(v);
}
