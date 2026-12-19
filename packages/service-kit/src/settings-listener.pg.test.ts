// Regresi: fetch snapshot pengaturan yang gagal beberapa kali berturut-turut (platform lambat/cold start) tidak boleh membuat
// saklar (mis. maintenance.enabled) tertinggal sampai polling berikutnya — listener harus terus mencoba dengan backoff.
// Postgres ASLI (RAVE_PG_TEST_URL) untuk LISTEN/NOTIFY; panggilan HTTP ke platform di-stub.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('settings listener: retry refresh sampai berhasil (Postgres asli)', () => {
  let mod: typeof import('./settings.js');
  let pool: pg.Pool;
  let calls = 0;
  const FAILS = 3; // kode lama menyerah setelah 3 percobaan

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    vi.resetModules();
    mod = await import('./settings.js');
    pool = new pg.Pool({ connectionString: PG_URL, max: 1 });
    vi.stubGlobal('fetch', async () => {
      calls++;
      if (calls <= FAILS) throw new TypeError('fetch failed (tes: platform lambat)');
      return new Response(JSON.stringify({ version: 7, values: { 'maintenance.enabled': true } }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await pool?.end();
  });

  it('NOTIFY → refresh gagal 3× → tetap diterapkan tanpa menunggu polling', async () => {
    expect(mod.settings.bool('maintenance.enabled')).toBe(false);
    const l = mod.startSettingsListener('test', { debounceMs: 10 });
    try {
      // Tunggu LISTEN aktif (start memicu satu refresh; hitung ulang dari NOTIFY eksplisit sesudahnya).
      await new Promise((r) => setTimeout(r, 500));
      await pool.query(`SELECT pg_notify($1, '7')`, [mod.SETTINGS_CHANNEL]);
      const end = Date.now() + 15_000;
      while (!mod.settings.bool('maintenance.enabled') && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      expect(mod.settings.bool('maintenance.enabled')).toBe(true);
      expect(calls).toBeGreaterThan(FAILS);
    } finally {
      await l.close();
    }
  }, 30_000);
});
