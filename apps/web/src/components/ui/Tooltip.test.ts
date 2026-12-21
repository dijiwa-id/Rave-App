import { describe, expect, it } from 'vitest';
import { placeTip } from './tipPlacement';
import { tooltipText } from './Tooltip';

describe('placeTip', () => {
  const tip = { width: 120, height: 30 };
  it('di atas jangkar bila muat, terpusat', () => {
    expect(placeTip({ left: 200, top: 100, width: 40, bottom: 140 }, tip, 1000)).toEqual({ left: 160, top: 62 });
  });
  it('pindah ke bawah bila tidak muat di atas', () => {
    expect(placeTip({ left: 200, top: 10, width: 40, bottom: 50 }, tip, 1000).top).toBe(58);
  });
  it('dijepit ke tepi viewport kiri & kanan', () => {
    expect(placeTip({ left: 0, top: 100, width: 20, bottom: 120 }, tip, 360).left).toBe(8);
    expect(placeTip({ left: 350, top: 100, width: 20, bottom: 120 }, tip, 360).left).toBe(232);
  });
});

/** Elemen tiruan (tanpa jsdom): hanya API yang dipakai tooltipText. */
function fake(o: { label?: string; text?: string; attrs?: string[]; scroll?: [number, number]; truncate?: boolean; skip?: boolean }) {
  const el: any = {
    textContent: o.text ?? '',
    scrollWidth: o.scroll?.[0] ?? 0,
    clientWidth: o.scroll?.[1] ?? 0,
    getAttribute: (k: string) => (k === 'aria-label' ? (o.label ?? null) : null),
    hasAttribute: (k: string) => (o.attrs ?? []).includes(k),
    closest: (sel: string) => {
      if (sel.includes('data-no-tooltip')) return o.skip ? el : null;
      if (sel === '.truncate') return o.truncate ? el : null;
      return o.label !== undefined || o.text !== undefined ? el : null;
    },
  };
  return el as Element;
}

describe('tooltipText', () => {
  it('tombol ikon-saja → aria-label', () => {
    const el = fake({ label: 'Salin' });
    expect(tooltipText(el)).toEqual({ text: 'Salin', anchor: el });
  });
  it('tombol bertulisan tidak perlu tooltip', () => {
    expect(tooltipText(fake({ label: 'Simpan', text: 'Simpan' }))).toBeNull();
  });
  it('tombol InfoTip dan area data-no-tooltip dilewati', () => {
    expect(tooltipText(fake({ label: 'Keterangan: X', attrs: ['data-infotip'] }))).toBeNull();
    expect(tooltipText(fake({ label: 'Salin', skip: true }))).toBeNull();
  });
  it('teks terpotong menampilkan isi penuh; yang muat tidak', () => {
    expect(tooltipText(fake({ text: ' Nama panjang sekali ', truncate: true, scroll: [300, 100] }))?.text).toBe('Nama panjang sekali');
    expect(tooltipText(fake({ text: 'Pendek', truncate: true, scroll: [100, 100] }))).toBeNull();
  });
});
