// #74: klaim peran & KYC dibaca ulang dari IAM untuk aksi tak terpulihkan.
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthUser } from './auth.js';
import { freshAuthUser, setAuthzSourceForTests } from './authz-recheck.js';
import { HttpError } from './errors.js';

const stale: AuthUser = { sub: '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0001', roles: ['fan'], kyc: true, orgs: [{ id: 'o1', type: 'PROMOTOR', role: 'OWNER' } as any] };

describe('freshAuthUser', () => {
  afterEach(() => setAuthzSourceForTests(null));

  it('mengganti kyc & orgs dengan nilai terkini (peran dicabut setelah token terbit)', async () => {
    setAuthzSourceForTests(async () => ({ kyc: false, suspended: false, orgs: [{ id: 'o1', type: 'PROMOTOR', role: 'VIEWER', artist_id: null } as any] }));
    const u = await freshAuthUser('t', stale);
    expect(u.kyc).toBe(false);
    expect(u.orgs).toEqual([expect.objectContaining({ id: 'o1', role: 'VIEWER', artistId: null })]);
    expect(u.sub).toBe(stale.sub);
  });

  it('akun ditangguhkan → 403', async () => {
    setAuthzSourceForTests(async () => ({ kyc: true, suspended: true, orgs: [] }));
    await expect(freshAuthUser('t', stale)).rejects.toMatchObject({ status: 403 });
  });

  it('akun dihapus (IAM 404) → 403', async () => {
    setAuthzSourceForTests(async () => {
      throw new HttpError(404, 'Not Found');
    });
    await expect(freshAuthUser('t', stale)).rejects.toMatchObject({ status: 403 });
  });

  it('IAM tidak terjangkau → 503 (gagal tertutup, klaim lama tidak dipakai)', async () => {
    setAuthzSourceForTests(async () => {
      throw new HttpError(502, 'Bad Gateway');
    });
    await expect(freshAuthUser('t', stale)).rejects.toMatchObject({ status: 503 });
  });

  it('token service tidak dicek ulang', async () => {
    setAuthzSourceForTests(async () => {
      throw new Error('tidak boleh dipanggil');
    });
    const svc = { ...stale, roles: ['service'] } as AuthUser;
    expect(await freshAuthUser('t', svc)).toBe(svc);
  });
});
