import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { nextTabIndex, tabChangeOpts, resolveTab, Tabs, type TabDef } from './Tabs';

const tabs: TabDef[] = [
  { id: 'a', label: 'Satu', render: () => <p>isi-a</p> },
  { id: 'b', label: 'Dua', badge: 3, render: () => <p>isi-b</p> },
  { id: 'c', label: 'Tiga', badge: 0, keepMounted: true, render: () => <p>isi-c</p> },
];
const html = (value: string) => renderToStaticMarkup(<Tabs tabs={tabs} value={value} onChange={() => {}} label="Bagian" />);
const attr = (s: string, a: string) => new RegExp(`${a}="([^"]*)"`).exec(s)?.[1];

describe('Tabs showAll', () => {
  it('semua panel tampil dan bilah disembunyikan', () => {
    const out = renderToStaticMarkup(<Tabs tabs={tabs} value="a" onChange={() => {}} label="Bagian" showAll />);
    expect(out).toContain('isi-a');
    expect(out).toContain('isi-b');
    expect(out).toContain('isi-c');
    expect(out).not.toMatch(/role="tabpanel"[^>]*hidden/);
    expect(/<div hidden=""[^>]*overflow-x-auto/.test(out)).toBe(true);
  });
});

describe('Tabs markup', () => {
  it('role tablist/tab/tabpanel + aria saling terhubung', () => {
    const out = html('b');
    expect(out).toContain('role="tablist"');
    expect(out).toContain('aria-label="Bagian"');
    expect(out.match(/role="tab"/g)).toHaveLength(3);
    expect(out.match(/role="tabpanel"/g)).toHaveLength(3);
    const controls = attr(out, 'aria-controls')!;
    expect(out).toContain(`id="${controls}"`);
    const labelled = attr(out, 'aria-labelledby')!;
    expect(out).toContain(`id="${labelled}"`);
  });
  it('roving tabindex: hanya tab aktif yang 0', () => {
    const out = html('b');
    expect(out.match(/tabindex="0"/g)).toHaveLength(2); // tab aktif + panel aktif
    expect(out.match(/tabindex="-1"/g)).toHaveLength(2);
    expect(/aria-selected="true"[^>]*>/.exec(out)).toBeTruthy();
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1);
  });
  it('panel lazy: hanya panel aktif yang dirender; keepMounted menunggu dibuka dulu', () => {
    const out = html('a');
    expect(out).toContain('isi-a');
    expect(out).not.toContain('isi-b');
    expect(out).not.toContain('isi-c');
    expect(out.match(/hidden=""/g)).toHaveLength(2);
  });
  it('badge hanya tampil bila bukan 0/kosong', () => {
    const out = html('a');
    expect(out).toContain('>3<');
    expect(out).not.toContain('>0<');
  });
  it('nilai tak dikenal → tab pertama aktif', () => {
    expect(html('zzz')).toContain('isi-a');
  });
});

describe('nextTabIndex', () => {
  it('panah berputar, Home/End, tombol lain diabaikan', () => {
    expect(nextTabIndex('ArrowRight', 0, 3)).toBe(1);
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2);
    expect(nextTabIndex('Home', 2, 3)).toBe(0);
    expect(nextTabIndex('End', 0, 3)).toBe(2);
    expect(nextTabIndex('Enter', 0, 3)).toBeNull();
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull();
  });
});

describe('tabChangeOpts', () => {
  it('keyboard mengganti entri history, pointer menambah', () => {
    expect(tabChangeOpts('keyboard').replace).toBe(true);
    expect(tabChangeOpts('pointer').replace).toBe(false);
  });
});

describe('resolveTab', () => {
  it('nilai tak dikenal atau kosong → default', () => {
    expect(resolveTab('history', ['report', 'history'] as const, 'report')).toBe('history');
    expect(resolveTab('x', ['report', 'history'] as const, 'report')).toBe('report');
    expect(resolveTab(null, ['report', 'history'] as const, 'report')).toBe('report');
  });
});
