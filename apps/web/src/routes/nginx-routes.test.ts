// Penjaga issue #27: allowlist rute SPA di nginx ($rave_spa_fallback) HARUS sama dengan rute absolut di router.
// Rute yang terlewat di nginx = halaman valid yang mendadak 404 untuk pengguna; rute berlebih = 404 lunak tetap 200.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../../', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, root), 'utf8');
const nginx = read('infra/docker/nginx/default.conf.template');

/** Segmen pertama semua `path: '/xxx'` absolut di berkas rute + main.tsx. */
function routerSegments(): string[] {
  const src = ['apps/web/src/routes/fan.tsx', 'apps/web/src/routes/b2b.tsx', 'apps/web/src/main.tsx'].map(read).join('\n');
  const segs = new Set<string>();
  for (const m of src.matchAll(/path:\s*'\/([^'/:*]+)/g)) segs.add(m[1]);
  return [...segs].sort();
}

function nginxSegments(): string[] {
  const m = nginx.match(/"~\^\/\(\?:\(\?:([^)]*)\)\(\?:\/\.\*\)\?\)\?\$"\s+"\/index\.html"/);
  if (!m) throw new Error('map $rave_spa_fallback tidak ditemukan / formatnya berubah');
  return m[1].split('|').sort();
}

describe('nginx: allowlist rute SPA (issue #27)', () => {
  it('sama persis dengan segmen pertama rute absolut di router', () => {
    expect(nginxSegments()).toEqual(routerSegments());
  });

  it('rute tak dikenal jatuh ke 404 sungguhan (named location), bukan index.html', () => {
    expect(nginx).toMatch(/default\s+"@rave_notfound"/);
    expect(nginx).toMatch(/location @rave_notfound \{[^}]*return 404;/);
    expect(nginx).toMatch(/try_files \$uri \$uri\/ \$rave_spa_fallback;/);
  });

  it('error_page 404 tidak di level server (aset hilang tetap 404 polos)', () => {
    const outside = nginx.replace(/location @rave_notfound \{[^}]*\}/, '');
    expect(outside).not.toMatch(/error_page\s+404/);
  });

  it('sitemap hanya memuat rute publik yang valid & tak memuat area privat', () => {
    const block = nginx.match(/location = \/sitemap\.xml \{[\s\S]*?\n  \}/)?.[0] ?? '';
    const paths = [...block.matchAll(/\$host(\/[^<]*)</g)].map((m) => m[1]);
    const allowed = new Set(routerSegments());
    expect(paths.length).toBeGreaterThan(10);
    for (const p of paths) {
      const seg = p.split('/')[1];
      expect(seg === '' || allowed.has(seg), `sitemap memuat ${p} yang bukan rute`).toBe(true);
      expect(/^\/(studio|promotor|podcaster|admin|login|onboarding|verify|epk|app)(\/|$)/.test(p), `sitemap memuat area privat ${p}`).toBe(false);
    }
  });

  it('robots.txt melarang area privat & menunjuk sitemap', () => {
    const block = nginx.match(/location = \/robots\.txt \{[\s\S]*?\n  \}/)?.[0] ?? '';
    for (const d of ['/v1/', '/studio', '/promotor', '/podcaster', '/admin', '/login']) expect(block).toContain(`Disallow: ${d}`);
    expect(block).toContain('Sitemap: $rave_seo_scheme://$host/sitemap.xml');
  });
});

describe('nginx: JWKS publik (issue #39)', () => {
  it('/.well-known/jwks.json diteruskan ke gateway (bukan HTML SPA) dengan keepalive upstream', () => {
    const block = nginx.match(/location = \/\.well-known\/jwks\.json \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(block).toContain('proxy_pass http://rave_gateway;');
    expect(block).toContain('proxy_http_version 1.1;');
    expect(block).toContain('proxy_set_header Connection "";');
  });
});

describe('nginx: cache aset statis publik (performa P-3)', () => {
  it('/textures/ dan logo public di-cache 30 hari tanpa immutable (nama tidak ber-hash)', () => {
    for (const re of [/location \/textures\/ \{[\s\S]*?\n  \}/, /location ~ \^\/\(rave-logo[\s\S]*?\n  \}/]) {
      const block = nginx.match(re)?.[0] ?? '';
      expect(block).toContain('max-age=2592000');
      expect(block).toContain('stale-while-revalidate');
      expect(block).not.toContain('immutable');
      expect(block).toContain('try_files $uri =404;');
    }
  });

  it('aset ber-hash /assets/ tetap immutable 1 tahun', () => {
    expect(nginx.match(/location \/assets\/ \{[\s\S]*?\n  \}/)?.[0] ?? '').toContain('max-age=31536000, immutable');
  });
});
