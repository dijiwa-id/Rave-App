import { beforeEach, describe, expect, it, vi } from 'vitest';

// Penyimpanan lokal tiruan (lingkungan uji node) — dipasang sebelum store dimuat (persist membaca window.localStorage).
const mem = new Map<string, string>();
const storage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size;
  },
};
vi.stubGlobal('localStorage', storage);
vi.stubGlobal('window', { localStorage: storage });

const { migratePrefs, PREFS_VERSION, usePrefs } = await import('./prefs');

beforeEach(() => mem.clear());

describe('normalisasi volume bawaan', () => {
  it('pengguna baru: menyala', () => {
    expect(usePrefs.getInitialState().normalize).toBe(true);
  });

  it('v0 (bawaan lama false, belum pernah disentuh) → menyala, preferensi lain utuh', () => {
    const out = migratePrefs({ normalize: false, eqOn: true, eq: [1, 2, 3, 4, 5, 6], vinylMotion: false }, 0);
    expect(out).toMatchObject({ normalize: true, eqOn: true, eq: [1, 2, 3, 4, 5, 6], vinylMotion: false });
  });

  it('v0 yang sudah menyala tetap menyala', () => {
    expect(migratePrefs({ normalize: true }, 0).normalize).toBe(true);
  });

  it('sejak v1, pilihan mati yang eksplisit dihormati', () => {
    expect(migratePrefs({ normalize: false }, PREFS_VERSION).normalize).toBe(false);
  });

  it('data rusak/kosong tidak melempar', () => {
    expect(migratePrefs(null, 0)).toEqual({ normalize: true });
    expect(migratePrefs('x', 0)).toEqual({ normalize: true });
  });

  it('rehidrasi dari localStorage v0 menyalakan; mematikan setelahnya tersimpan sebagai v1', async () => {
    mem.set('rave-prefs', JSON.stringify({ state: { normalize: false, eqOn: false }, version: 0 }));
    await usePrefs.persist.rehydrate();
    expect(usePrefs.getState().normalize).toBe(true);
    usePrefs.getState().set({ normalize: false });
    const saved = JSON.parse(mem.get('rave-prefs')!);
    expect(saved).toMatchObject({ version: PREFS_VERSION, state: { normalize: false } });
    await usePrefs.persist.rehydrate();
    expect(usePrefs.getState().normalize).toBe(false);
  });
});
