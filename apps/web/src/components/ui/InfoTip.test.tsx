import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureLocale, useLocale } from '@/lib/i18n';
import { Field, Input, InfoTip } from './index';

beforeAll(async () => {
  await ensureLocale('id', ['common']);
  useLocale.setState({ locale: 'id' });
  // renderToStaticMarkup memakai snapshot awal zustand → samakan dengan state yang sudah memuat kamus.
  Object.assign(useLocale.getInitialState(), useLocale.getState());
});

// Interaksi (hover/fokus/Esc/klik luar) diverifikasi di browser headless — tidak ada jsdom di repo.
describe('InfoTip (markup)', () => {
  it('tombol berlabel, aria-expanded=false, teks keterangan sr-only, popup tertutup', () => {
    const out = renderToStaticMarkup(<InfoTip label="Harga" descId="d1">Dalam rupiah utuh</InfoTip>);
    expect(out).toContain('aria-label="Keterangan: Harga"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).toMatch(/<span id="d1" class="sr-only">Dalam rupiah utuh<\/span>/);
    expect(out).not.toContain('role="tooltip"');
  });
});

describe('Field hint', () => {
  it('hint → InfoTip; kontrol mengacu ke teks keterangan lewat aria-describedby; label tidak tercemar', () => {
    const out = renderToStaticMarkup(<Field label="Judul" hint="Maksimal 80 huruf, tanpa emoji atau tautan"><Input /></Field>);
    const d = /aria-describedby="([^"]+)"/.exec(out)![1]!;
    expect(out).toContain(`id="${d}"`);
    expect(/<label[^>]*>([^<]*)<\/label>/.exec(out)![1]).toBe('Judul');
  });
  it('hintMode=inline atau hint pendek tetap teks biasa', () => {
    const forced = renderToStaticMarkup(<Field label="Judul" hint="Maksimal 80 huruf, tanpa emoji atau tautan" hintMode="inline"><Input /></Field>);
    expect(forced).not.toContain('<button');
    const short = renderToStaticMarkup(<Field label="Judul" hint="opsional"><Input /></Field>);
    expect(short).not.toContain('<button');
    expect(short).toContain('opsional');
  });
});
