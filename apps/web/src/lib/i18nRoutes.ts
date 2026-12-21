/**
 * Sumber tunggal: namespace kamus yang dimuat sebelum render pertama per rute. Dipakai `lib/i18n.ts` (runtime) dan
 * `vite.config.ts` (modulepreload di <head>) — berkas ini TIDAK boleh mengimpor apa pun (dibaca juga oleh Node).
 * Aturan pertama yang cocok menang; `common` selalu ikut. Namespace yang terlewat tetap aman (useDict men-Suspend),
 * hanya saja memicu waterfall singkat.
 */
export const I18N_ROUTE_RULES: ReadonlyArray<readonly [pattern: string, namespaces: readonly string[]]> = [
  // Landing tidak memakai kamus `company` (halaman perusahaan saja) — hemat ~16 KB gz di rute paling berat.
  ['^/$', ['public']],
  ['^/admin(/|$)', ['admin', 'b2b', 'cms', 'insights', 'live']],
  ['^/(studio|promotor|podcaster)(/|$)', ['b2b']],
  ['^/live(/|$)', ['live']],
  ['^/app/live(/|$)', ['fan', 'live']],
  ['^/app(/|$)', ['fan']],
];
export const I18N_DEFAULT_NAMESPACES: readonly string[] = ['public', 'company'];

export function i18nNamespacesForPath(path: string): string[] {
  const hit = I18N_ROUTE_RULES.find(([p]) => new RegExp(p).test(path));
  return ['common', ...(hit ? hit[1] : I18N_DEFAULT_NAMESPACES)];
}
