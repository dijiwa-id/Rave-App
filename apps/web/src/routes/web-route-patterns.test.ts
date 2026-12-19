// Penjaga #37: daftar pola rute di @rave/domain (allowlist label metrik telemetri) HARUS sama dengan rute router.
import { WEB_ROUTE_PATTERNS } from '@rave/domain/web-routes';
import { describe, expect, it } from 'vitest';
import type { RouteObject } from 'react-router-dom';
import { b2bRoutes } from './b2b';
import { fanRoutes, publicRoutes } from './fan';

function walk(rs: RouteObject[], base: string, out: Set<string>) {
  for (const r of rs) {
    let p = base;
    if (r.path) p = r.path.startsWith('/') ? r.path : base.replace(/\/$/, '') + '/' + r.path;
    if (r.path) out.add(p);
    if (r.index) out.add(base || '/');
    if (r.children) walk(r.children, p, out);
  }
}

describe('WEB_ROUTE_PATTERNS', () => {
  it('sama persis dengan pola rute router (perbarui packages/domain/src/web-routes.ts bila rute berubah)', () => {
    const out = new Set<string>();
    walk([...publicRoutes, fanRoutes, ...b2bRoutes], '', out);
    expect([...WEB_ROUTE_PATTERNS].sort()).toEqual([...out].sort());
  });
});
