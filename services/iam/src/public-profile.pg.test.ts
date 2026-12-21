// Profil tampil-publik (Postgres ASLI, RAVE_PG_TEST_URL): hanya nama & avatar; akun beku/dihapus tidak keluar.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@rave/service-kit';
import { asService, authAs, pgTestHarness } from '@rave/service-kit/testing';
import { anonymizeUser } from './core.js';
import { publicProfileRoutes } from './public-profile.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('iam: public-profiles (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const mk = async (name: string, extra = '') => {
    const id = uuidv7();
    await h.q(`INSERT INTO users (id, email, phone, display_name, avatar_url, city, bio) VALUES ($1::uuid,$2,'+62811'||right($1::text,12),'${name}','/v1/catalog/media/a.jpg','Bandung','rahasia')`, [id, `${id}@x.test`]);
    if (extra) await h.q(extra, [id]);
    return id;
  };
  beforeAll(async () => {
    h = await pgTestHarness('fd_iam', new URL('../migrations/', import.meta.url), (a, ctx) => publicProfileRoutes(a, ctx as any));
  }, 60_000);
  afterAll(() => h?.close());
  const post = async (ids: unknown, headers?: Record<string, string>) => h.app.inject({ method: 'POST', url: '/internal/users/public-profiles', headers: headers ?? (await asService()), payload: { ids } as any });

  it('aktif → nama & avatar saja; beku & dihapus (UU PDP) disaring', async () => {
    const ok = await mk('Raka');
    const frozen = await mk('Beku', `UPDATE users SET suspended_at = now() WHERE id = $1`);
    const gone = await mk('Hapus');
    await h.db.tx((c: any) => anonymizeUser(c, gone));
    const res = await post([ok, frozen, gone, uuidv7()]);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([{ id: ok, name: 'Raka', avatar_url: '/v1/catalog/media/a.jpg' }]);
    expect(JSON.stringify(res.json())).not.toMatch(/@x\.test|rahasia|Bandung|\+62811/);
  });
  it('validasi & akses', async () => {
    expect((await post(['bukan-uuid'])).statusCode).toBe(400);
    expect((await post(Array.from({ length: 201 }, () => uuidv7()))).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'POST', url: '/internal/users/public-profiles', payload: { ids: [] } })).statusCode).toBe(401);
    expect((await post([], await authAs({ sub: uuidv7() }))).statusCode).toBe(403);
    expect((await post([])).json().data).toEqual([]);
  });
});
