import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, History } from "lucide-react";
import { SETTING_GROUPS, SETTINGS, SETTINGS_BY_KEY, type SettingDef } from "@rave/domain/settings";
import { api, fmt } from "@/lib/api";
import { useDict } from "@/lib/i18n";
import { fmtSetting } from "@/lib/settingFormat";
import type { SettingsHistoryItem } from "@/lib/types";
import { Card, cx, Select } from "@/components/ui";
import { Empty, QueryState, Table } from "@/components/b2b/common";

/**
 * Riwayat perubahan pengaturan (tab "Riwayat"). `keys` membatasi ke kunci milik satu layanan (filter `keys=` di API);
 * tanpa `keys` = semua pengaturan platform. `k`/`setK` = kunci tunggal terpilih (dari tautan "riwayat" per pengaturan).
 */
export function ChangeHistory({
  k,
  setK,
  keys,
}: {
  k: string;
  setK: (k: string) => void;
  keys?: readonly string[];
}) {
  const t = useDict("admin").settings;
  const [limit, setLimit] = useState<number>(5);
  const [open, setOpen] = useState<string | null>(null);
  const scope = keys ? keys.join(",") : "";
  const options = keys ? SETTINGS.filter((s) => keys.includes(s.key)) : SETTINGS;
  const q = useQuery({
    queryKey: ["platform-settings-history", scope, k],
    queryFn: () =>
      api<{ data: SettingsHistoryItem[] }>(
        "/v1/admin/platform/settings/history",
        { query: { key: k || undefined, keys: !k && scope ? scope : undefined } },
      ),
    staleTime: 15_000,
  });
  const all = q.data?.data ?? [];
  const rows = limit ? all.slice(0, limit) : all;
  /** Nilai lengkap untuk panel detail (objek → JSON rapi). */
  const full = (v: unknown, def?: SettingDef) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? JSON.stringify(v, null, 2)
      : fmtSetting(v, def);
  return (
    <Card>
      <header className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-dashed border-b2b-line pb-3">
        <h2 className="flex items-center gap-2 text-base font-bold text-b2b-ink">
          <History className="size-4" /> {t.historyTitle}
        </h2>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <Select
            value={k}
            onChange={(e) => setK(e.target.value)}
            aria-label={t.allSettings}
            className="!min-h-9 !w-full sm:!w-56 !py-1.5 text-sm"
          >
            <option value="">{t.allSettings}</option>
            {options.map((s) => (
              <option key={s.key} value={s.key}>
                {SETTING_GROUPS[s.group].label} · {s.label}
              </option>
            ))}
          </Select>
          <label className="flex items-center gap-2 font-label text-xs font-bold tracking-[0.12em] text-b2b-muted uppercase">
            {t.historyView}
            <Select
              value={String(limit)}
              onChange={(e) => setLimit(Number(e.target.value))}
              className="!min-h-9 !w-36 !py-1.5 font-sans text-sm tracking-normal normal-case"
            >
              {[5, 10, 25].map((n) => (
                <option key={n} value={n}>
                  {t.historyRows(n)}
                </option>
              ))}
              <option value="0">{t.historyAll}</option>
            </Select>
          </label>
        </div>
      </header>
      <QueryState
        q={q}
        empty={
          q.data && !all.length ? <Empty title={t.noHistory} /> : undefined
        }
      >
        <Table head={[...t.historyHead, ""]} className="border-0">
          {rows.map((h) => {
            const def = SETTINGS_BY_KEY[h.key];
            const isOpen = open === h.id;
            return (
              <Fragment key={h.id}>
                <tr>
                  <td className="whitespace-nowrap">
                    {fmt.dateTime(h.created_at)}
                  </td>
                  <td className="max-w-[14rem]">
                    <span className="block truncate">
                      {def?.label ?? h.key}
                    </span>
                    <span className="block truncate font-mono text-xs font-normal text-b2b-muted">
                      {h.key}
                    </span>
                  </td>
                  <td className="max-w-[18rem]">
                    <span
                      className="flex min-w-0 items-center gap-1.5"
                      title={`${fmtSetting(h.old_value, def)} → ${fmtSetting(h.new_value, def)}`}
                    >
                      <span className="min-w-0 truncate text-b2b-muted line-through">
                        {fmtSetting(h.old_value, def)}
                      </span>
                      <span className="shrink-0 text-b2b-muted">→</span>
                      <strong className="min-w-0 truncate">
                        {fmtSetting(h.new_value, def)}
                      </strong>
                    </span>
                  </td>
                  <td className="max-w-[16rem]">
                    <span className="block truncate" title={h.reason}>
                      {h.reason}
                    </span>
                  </td>
                  <td className="whitespace-nowrap">
                    {h.by_name ?? h.by_user_id?.slice(0, 8) ?? t.system}
                  </td>
                  <td className="text-right">
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => setOpen(isOpen ? null : h.id)}
                      className="inline-flex items-center gap-1 font-label text-xs font-bold tracking-[0.1em] text-b2b-muted uppercase hover:text-b2b-ink"
                    >
                      {isOpen ? t.historyHide : t.historyDetail}
                      <ChevronDown
                        className={cx(
                          "size-3.5 transition",
                          isOpen && "rotate-180",
                        )}
                      />
                    </button>
                  </td>
                </tr>
                {isOpen && (
                  <tr>
                    <td colSpan={6} className="!font-normal">
                      <div className="grid gap-3 md:grid-cols-2">
                        {(
                          [
                            ["historyBefore", h.old_value],
                            ["historyAfter", h.new_value],
                          ] as const
                        ).map(([lbl, v]) => (
                          <div key={lbl} className="min-w-0">
                            <p className="mb-1 font-label text-xs font-bold tracking-[0.12em] text-b2b-muted uppercase">
                              {t[lbl]}
                            </p>
                            <pre className="max-h-64 overflow-auto border-2 border-b2b-line bg-b2b-bg p-3 font-mono text-xs whitespace-pre-wrap break-words">
                              {full(v, def)}
                            </pre>
                          </div>
                        ))}
                        <p className="text-xs text-b2b-muted md:col-span-2">
                          {h.reason}
                        </p>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </Table>
        {all.length > rows.length && (
          <div className="mt-3 flex items-center justify-between gap-3 text-xs text-b2b-muted">
            <span>{t.historyShowing(rows.length, all.length)}</span>
            <button
              type="button"
              onClick={() => setLimit(0)}
              className="font-label text-xs font-bold tracking-[0.1em] uppercase hover:text-b2b-ink"
            >
              {t.historyAll} →
            </button>
          </div>
        )}
      </QueryState>
    </Card>
  );
}
