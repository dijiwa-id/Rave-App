import { create } from 'zustand';
import type { Dict } from '@/locales/id';

/**
 * i18n RAVE (Bahasa Indonesia + English).
 *
 * - Kamus bertipe per namespace di `src/locales/{id,en}/<ns>.ts`. Kamus EN wajib `Shape<typeof id>` → kunci yang
 *   hilang/berlebih gagal di typecheck, jadi kedua bahasa selalu lengkap.
 * - Pemakaian di komponen: `const d = useDict('fan')` lalu `d.home.title` / `d.home.greet(name)` (nilai fungsi untuk
 *   kalimat berparameter & jamak). Di luar React (store, lib): `dict('common').x`.
 * - Kamus dimuat per bahasa × namespace (chunk terpisah, `i18n-<bahasa>-<ns>`): hanya bahasa aktif yang diunduh, dan
 *   namespace besar (admin/cms/b2b/live) baru diunduh saat halamannya dibuka. `initLocale` memuat `common` + namespace
 *   untuk rute pertama sebelum render; namespace lain di-Suspend (useDict melempar promise) sampai siap — tidak pernah
 *   ada kunci mentah/teks bahasa lain yang berkedip. Ganti bahasa memuat dulu semua namespace yang sedang terpakai.
 * - Urutan pemilihan bahasa: pilihan akun (`users.locale`) → pilihan tersimpan di perangkat → bahasa browser →
 *   `general.default_locale` (Super Admin).
 * - Ganti bahasa me-remount pohon aplikasi (lihat main.tsx) agar SEMUA teks & format tanggal/angka konsisten;
 *   audio pemutar hidup di store sehingga tidak terputus.
 */

export type Locale = 'id' | 'en';
export const LOCALES: { code: Locale; label: string; short: string; tag: string }[] = [
  { code: 'id', label: 'Bahasa Indonesia', short: 'ID', tag: 'id-ID' },
  { code: 'en', label: 'English', short: 'EN', tag: 'en-US' },
];

/** Bentuk kamus terjemahan: string → string, fungsi dipertahankan, array/objek ditelusuri. */
export type Shape<T> = T extends string
  ? string
  : T extends (...args: infer A) => string
    ? (...args: A) => string
    : T extends readonly unknown[]
      ? { [K in keyof T]: Shape<T[K]> }
      : T extends object
        ? { [K in keyof T]: Shape<T[K]> }
        : T;

const STORAGE_KEY = 'rave-locale';

function readStored(): Locale | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'id' || v === 'en' ? v : null;
  } catch {
    return null;
  }
}
function writeStored(l: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, l);
  } catch {
    /* storage diblokir — pilihan tetap berlaku di sesi ini */
  }
}
function fromBrowser(): Locale | null {
  if (typeof navigator === 'undefined') return null;
  for (const l of navigator.languages ?? [navigator.language]) {
    const s = l.toLowerCase();
    if (s.startsWith('id') || s.startsWith('ms')) return 'id';
    if (s.startsWith('en')) return 'en';
  }
  return null;
}

export type Ns = keyof Dict;
type Loaded = Partial<{ [N in Ns]: Shape<Dict[N]> }>;
const NAMESPACES: Ns[] = ['common', 'public', 'company', 'fan', 'live', 'b2b', 'admin', 'cms', 'premium', 'insights'];

// Impor statis per berkas agar bundler memecahnya jadi chunk sendiri (nama chunk diatur di vite.config).
const LOADERS: Record<Locale, Record<Ns, () => Promise<{ default: unknown }>>> = {
  id: {
    common: () => import('@/locales/id/common'),
    public: () => import('@/locales/id/public'),
    company: () => import('@/locales/id/company'),
    fan: () => import('@/locales/id/fan'),
    live: () => import('@/locales/id/live'),
    b2b: () => import('@/locales/id/b2b'),
    admin: () => import('@/locales/id/admin'),
    cms: () => import('@/locales/id/cms'),
    premium: () => import('@/locales/id/premium'),
    insights: () => import('@/locales/id/insights'),
  },
  en: {
    common: () => import('@/locales/en/common'),
    public: () => import('@/locales/en/public'),
    company: () => import('@/locales/en/company'),
    fan: () => import('@/locales/en/fan'),
    live: () => import('@/locales/en/live'),
    b2b: () => import('@/locales/en/b2b'),
    admin: () => import('@/locales/en/admin'),
    cms: () => import('@/locales/en/cms'),
    premium: () => import('@/locales/en/premium'),
    insights: () => import('@/locales/en/insights'),
  },
};

interface LocaleState {
  locale: Locale;
  /** true bila bahasa dipilih pengguna (perangkat/akun), bukan tebakan — default platform tidak menimpanya. */
  explicit: boolean;
  dicts: Partial<Record<Locale, Loaded>>;
}

const stored = readStored();
/** Pratinjau CMS: iframe editor memaksa bahasa lewat `?cms_lang=` tanpa menyimpan pilihan. */
const forced = (() => {
  if (typeof window === 'undefined') return null;
  const v = new URLSearchParams(window.location.search).get('cms_lang');
  return v === 'id' || v === 'en' ? v : null;
})();
export const useLocale = create<LocaleState>(() => ({
  locale: forced ?? stored ?? fromBrowser() ?? 'id',
  explicit: !!stored || !!forced,
  dicts: {},
}));

const pending = new Map<string, Promise<void>>();
/** Muat satu namespace untuk satu bahasa (dedupe; gagal → boleh dicoba lagi). */
export function loadNamespace(l: Locale, ns: Ns): Promise<void> {
  if (useLocale.getState().dicts[l]?.[ns]) return Promise.resolve();
  const key = `${l}:${ns}`;
  let p = pending.get(key);
  if (!p) {
    p = LOADERS[l][ns]()
      .then((m) =>
        useLocale.setState((s) => ({ dicts: { ...s.dicts, [l]: { ...s.dicts[l], [ns]: m.default } } })),
      )
      .finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

/** Pastikan namespace untuk bahasa tersedia. */
export function ensureLocale(l: Locale, namespaces: Ns[] = ['common']): Promise<void> {
  return Promise.all(namespaces.map((n) => loadNamespace(l, n))).then(() => undefined);
}

/** Namespace yang hampir pasti dipakai rute pertama (hindari waterfall setelah chunk halaman). */
export function namespacesForPath(path: string): Ns[] {
  const ns: Ns[] = ['common'];
  if (/^\/admin(\/|$)/.test(path)) ns.push('admin', 'b2b', 'cms', 'insights');
  else if (/^\/(studio|promotor|podcaster)(\/|$)/.test(path)) ns.push('b2b');
  else if (/^\/live(\/|$)/.test(path)) ns.push('live');
  else if (/^\/app(\/|$)/.test(path)) ns.push('fan');
  else ns.push('public', 'company');
  return ns;
}

function applyDocument(l: Locale) {
  if (typeof document !== 'undefined') document.documentElement.lang = l;
}

/**
 * Ganti bahasa. `explicit` = pilihan pengguna (disimpan di perangkat). Penyimpanan ke akun dilakukan pemanggil
 * (lihat `useLanguageSwitch` di components/LanguageSwitch) agar lib ini tidak bergantung pada API/auth.
 */
let localeSeq = 0;
export async function setLocale(l: Locale, opts: { explicit?: boolean } = {}) {
  const explicit = opts.explicit ?? true;
  const seq = ++localeSeq;
  // Muat semua namespace yang sedang terpakai di bahasa baru dulu → remount tidak suspend/berkedip.
  const inUse = NAMESPACES.filter((n) => useLocale.getState().dicts[useLocale.getState().locale]?.[n]);
  await ensureLocale(l, inUse.length ? inUse : ['common']);
  // Panggilan lebih baru (mis. EN lalu cepat ID saat chunk EN belum selesai) menang — jangan timpa dengan hasil lama.
  if (seq !== localeSeq) return;
  if (explicit) writeStored(l);
  applyDocument(l);
  useLocale.setState((s) => ({ locale: l, explicit: explicit || s.explicit }));
}

/** Terapkan default platform hanya bila pengguna belum memilih dan browser tidak memberi petunjuk. */
export function applyPlatformDefault(l: unknown) {
  const st = useLocale.getState();
  if ((l === 'id' || l === 'en') && !st.explicit && !fromBrowser() && st.locale !== l) void setLocale(l, { explicit: false });
}

/** Muat kamus bahasa awal sebelum render pertama (dipanggil di main.tsx). */
export async function initLocale() {
  const first = typeof window === 'undefined' ? ['common' as Ns] : namespacesForPath(window.location.pathname);
  let l = useLocale.getState().locale;
  applyDocument(l);
  try {
    await ensureLocale(l, first);
  } catch {
    // chunk bahasa gagal dimuat (offline) → tetap jalan dalam Bahasa Indonesia
    l = 'id';
    useLocale.setState({ locale: 'id' });
    applyDocument('id');
    await ensureLocale('id', first).catch(() => ensureLocale('id'));
  }
}

export const currentLocale = () => useLocale.getState().locale;
/** Tag BCP-47 untuk Intl (tanggal, angka). */
export const localeTag = (l: Locale = currentLocale()) => (l === 'en' ? 'en-US' : 'id-ID');

/**
 * Kamus namespace untuk bahasa aktif (di luar React). Jatuh ke bahasa lain yang sudah termuat bila namespace-nya belum
 * ada (sambil memuatnya); melempar bila tak ada sama sekali — namespace harus dimuat lewat `useDict`/`ensureLocale`.
 */
export function dict<N extends Ns>(ns: N): Shape<Dict[N]> {
  const s = useLocale.getState();
  const hit = s.dicts[s.locale]?.[ns] ?? s.dicts[s.locale === 'id' ? 'en' : 'id']?.[ns];
  if (!hit) {
    void loadNamespace(s.locale, ns).catch(() => {});
    throw new Error(`Kamus "${ns}" belum dimuat`);
  }
  return hit as Shape<Dict[N]>;
}

/**
 * Hook: kamus namespace untuk bahasa aktif; komponen ikut render ulang saat bahasa berganti. Bila namespace belum
 * termuat, komponen di-Suspend (butuh <Suspense> di atasnya — ada di LocalizedApp & tiap rute lazy).
 */
export function useDict<N extends Ns>(ns: N): Shape<Dict[N]> {
  const locale = useLocale((s) => s.locale);
  const d = useLocale((s) => s.dicts[locale]?.[ns]);
  if (!d) throw loadNamespace(locale, ns);
  return d as Shape<Dict[N]>;
}
