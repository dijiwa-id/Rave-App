import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Img } from './Img';

const html = (el: React.ReactElement) => renderToStaticMarkup(el);

describe('Img', () => {
  it('default: lazy, decoding async, width/height terpasang', () => {
    const out = html(<Img src="/x/a.webp" alt="Sampul" width={40} height={40} className="size-10" />);
    expect(out).toContain('loading="lazy"');
    expect(out).toContain('decoding="async"');
    expect(out).toContain('width="40"');
    expect(out).toContain('height="40"');
    expect(out).toContain('alt="Sampul"');
    expect(out).toContain('class="size-10"');
    expect(out).not.toContain('fetchPriority');
  });

  it('priority: eager + fetchpriority high untuk gambar LCP', () => {
    const out = html(<Img src="/x/a.webp" alt="" width={10} height={10} priority />);
    expect(out).toContain('loading="eager"');
    expect(out).toMatch(/fetch[Pp]riority="high"/);
  });

  it('variant: URL media katalog memakai ?w= (DPR 1 di server render), URL lain apa adanya', () => {
    expect(html(<Img src="/v1/catalog/media/abc.png" alt="" width={40} height={40} variant={40} />)).toContain('src="/v1/catalog/media/abc.png?w=40"');
    expect(html(<Img src="https://cdn.example/a.png" alt="" width={40} height={40} variant={40} />)).toContain('src="https://cdn.example/a.png"');
    expect(html(<Img src="/v1/catalog/media/abc.png" alt="" width={40} height={40} />)).toContain('src="/v1/catalog/media/abc.png"');
  });

  it('src kosong tidak merender apa pun', () => {
    expect(html(<Img src={null} alt="" width={1} height={1} />)).toBe('');
    expect(html(<Img src="" alt="" width={1} height={1} />)).toBe('');
  });
});
