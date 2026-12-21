import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { I18N_ROUTE_RULES, i18nNamespacesForPath } from './i18nRoutes';

const SRC = join(__dirname, '..');
function walk(dir: string, out: string[] = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== 'locales') walk(p, out);
    } else if (/\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n)) out.push(p);
  }
  return out;
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p), src: readFileSync(p, 'utf8') }));

/**
 * Kamus dimuat lazy per namespace (#114): `dict('<ns>')` melempar bila namespace belum dimuat. Modul yang memakainya
 * (selain `common`, selalu dimuat) wajib juga memanggil `useDict('<ns>')` — hook itu yang menunggu kamus (Suspense).
 */
describe('i18n namespace lazy', () => {
  it("dict('<ns non-common>') hanya di modul yang juga useDict('<ns>')", () => {
    const bad: string[] = [];
    for (const { rel, src } of files) {
      if (rel === 'lib/i18n.ts') continue;
      for (const m of src.matchAll(/(?<![\w.])dict\('(\w+)'\)/g)) {
        if (m[1] !== 'common' && !src.includes(`useDict('${m[1]}')`)) bad.push(`${rel}: dict('${m[1]}')`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('pemakai helper berbasis dict() di modul bersama memanggil useDict namespace-nya', () => {
    // helper (diekspor dari modul bersama, memanggil dict(ns) saat dipanggil) → ns yang harus dimuat pemanggilnya
    const helpers: [RegExp, string][] = [
      [/\b(bookingStatusLabel|categoryLabels?|formatLabels?|zoneLabels?)\(/, 'b2b'],
    ];
    const bad: string[] = [];
    for (const { rel, src } of files) {
      if (rel === 'components/b2b/common.tsx') continue;
      for (const [re, ns] of helpers) if (re.test(src) && !src.includes(`useDict('${ns}')`)) bad.push(`${rel}: butuh useDict('${ns}')`);
    }
    expect(bad).toEqual([]);
  });

  it('aturan rute: common selalu ada; admin & /app/live memuat live', () => {
    expect(i18nNamespacesForPath('/')).toEqual(['common', 'public']);
    expect(i18nNamespacesForPath('/tentang')).toEqual(['common', 'public', 'company']);
    expect(i18nNamespacesForPath('/admin/live')).toEqual(expect.arrayContaining(['common', 'admin', 'live']));
    expect(i18nNamespacesForPath('/app/live/abc')).toEqual(expect.arrayContaining(['common', 'fan', 'live']));
    expect(i18nNamespacesForPath('/app/library')).toEqual(['common', 'fan']);
    expect(I18N_ROUTE_RULES.length).toBeGreaterThan(0);
  });
});
