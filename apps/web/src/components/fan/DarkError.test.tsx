import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { dict, ensureLocale, useLocale } from '@/lib/i18n';
import { DarkError } from './index';

// zustand memakai snapshot awal saat SSR → useDict tidak melihat kamus yang dimuat; arahkan ke dict() langsung.
vi.mock('@/lib/i18n', async (orig) => ({ ...(await orig<typeof import('@/lib/i18n')>()), useDict: (ns: never) => (dict as (n: never) => unknown)(ns) }));

beforeAll(async () => {
  useLocale.setState({ locale: 'id' });
  await ensureLocale('id', ['common']);
});

const err = (status: number, problem: Record<string, unknown>, message: string) => Object.assign(new Error(message), { status, problem });

describe('DarkError', () => {
  it('tidak membocorkan pesan mentah server; tombol coba lagi ≥ 44 px', () => {
    const out = renderToStaticMarkup(<DarkError error={err(500, {}, 'pg: connection refused 10.0.0.5')} retry={() => {}} />);
    expect(out).not.toContain('connection refused');
    expect(out).toContain('role="alert"');
    expect(out).toContain('h-12');
  });
  it('detail API 4xx ditampilkan; tanpa retry tidak ada tombol', () => {
    const out = renderToStaticMarkup(<DarkError error={err(404, { detail: 'Playlist tidak ditemukan' }, 'x')} />);
    expect(out).toContain('Playlist tidak ditemukan');
    expect(out).not.toContain('<button');
  });
});
