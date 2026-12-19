import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Field, Input, Select, Textarea } from './index';

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const attr = (s: string, a: string) => new RegExp(`${a}="([^"]*)"`).exec(s)?.[1];

describe('Field', () => {
  it('label for = id kontrol (Input, Select, Textarea)', () => {
    for (const child of [<Input key="i" />, <Select key="s" />, <Textarea key="t" />]) {
      const out = html(<Field label="Judul">{child}</Field>);
      const f = attr(out, 'for');
      expect(f).toBeTruthy();
      expect(out).toContain(`id="${f}"`);
    }
  });
  it('menghormati id bawaan', () => {
    const out = html(<Field label="X"><Input id="mine" /></Field>);
    expect(attr(out, 'for')).toBe('mine');
    expect(out.match(/id="/g)).toHaveLength(1);
  });
  it('meneruskan name hanya bila anak belum punya', () => {
    expect(html(<Field label="X" name="title"><Input /></Field>)).toContain('name="title"');
    expect(html(<Field label="X" name="title"><Input name="own" /></Field>)).toContain('name="own"');
  });
  it('galat tetap terhubung via aria-describedby', () => {
    const out = html(<Field label="X" error="Salah"><Input aria-describedby="h" /></Field>);
    expect(out).toContain('aria-invalid="true"');
    const d = attr(out, 'aria-describedby')!.split(' ');
    expect(d[0]).toBe('h');
    expect(out).toContain(`id="${d[1]}"`);
  });
  it('anak bukan kontrol tunggal: tanpa for yatim', () => {
    expect(html(<Field label="X"><div><Input /></div></Field>)).not.toContain('for=');
    expect(html(<Field label="X"><Input /><Input /></Field>)).not.toContain('for=');
  });
});
