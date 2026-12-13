// #79: GET /internal/admins?permission=… — admin aktif pemegang izin menurut matriks "Peran & Akses" terkini.
import { describe, expect, it } from 'vitest';
import { asService, authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { adminRoutes } from './admin.js';

const rows = [
  { id: 'a-super', admin_role: 'SUPER_ADMIN', is_admin: true, locale: 'en' },
  { id: 'a-ops', admin_role: 'OPS', is_admin: true, locale: null },
  { id: 'a-legacy', admin_role: null, is_admin: true, locale: 'id' }, // is_admin lama → OPS
  { id: 'a-fin', admin_role: 'FINANCE', is_admin: true, locale: 'id' },
];

async function call(headers: Record<string, string>, permission: string) {
  const f = fakeDb((sql) => (sql.includes('FROM users WHERE deleted_at IS NULL AND suspended_at IS NULL') ? rows : undefined));
  const app = await testApp((a) => adminRoutes(a, { db: f.db } as any));
  return { res: await app.inject({ method: 'GET', url: `/internal/admins?permission=${permission}`, headers }), f };
}

describe('/internal/admins (#79)', () => {
  it('hanya pemegang dispute.resolve (SUPER_ADMIN, OPS, is_admin lama), beserta locale', async () => {
    const { res } = await call(await asService(), 'dispute.resolve');
    expect(res.statusCode).toBe(200);
    const ids = res.json().data.map((d: any) => d.user_id).sort();
    expect(ids).toEqual(['a-legacy', 'a-ops', 'a-super']);
    expect(res.json().data.find((d: any) => d.user_id === 'a-super').locale).toBe('en');
  });

  it('izin tidak dikenal → 400; bukan token service → 403', async () => {
    expect((await call(await asService(), 'tidak.ada')).res.statusCode).toBe(400);
    expect((await call(await authAs({ sub: '0190c000-0000-7000-8000-000000000001' }), 'dispute.resolve')).res.statusCode).toBe(403);
  });
});
