// Batas laju uji WhatsApp tersimpan di DB (Postgres ASLI, RAVE_PG_TEST_URL): lintas restart/instance.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { claimWaTest, destHash, WA_LIMITS } from './wa-test-limit.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe('destHash', () => {
  it('deterministik & tidak memuat nomor', () => {
    expect(destHash('+6281234567890')).toBe(destHash('+6281234567890'));
    expect(destHash('+6281234567890')).not.toContain('81234567890');
    expect(destHash('+6281234567890')).not.toBe(destHash('+6281234567891'));
  });
});

describe.skipIf(!PG_URL)('platform: batas uji WhatsApp (Postgres asli)', () => {
  const schema = `wl_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const reset = () => pool.query(`TRUNCATE wa_test_sends`);

  function mkDb(): Db {
    return {
      pool, schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
        catch (e) { await c.query('ROLLBACK'); throw e; }
        finally { c.release(); }
      },
      close: async () => pool.end(),
    } as Db;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = mkDb();
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
  }, 60_000);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  it('per nomor tujuan: 2 per jam, lalu ditolak (meski admin berbeda)', async () => {
    await reset();
    const to = '+6281200000001';
    expect(await claimWaTest(db, { kind: 'send', actor: 'a1', dest: to })).toEqual({ ok: true });
    expect(await claimWaTest(db, { kind: 'send', actor: 'a2', dest: to })).toEqual({ ok: true });
    expect(await claimWaTest(db, { kind: 'send', actor: 'a3', dest: to })).toEqual({ ok: false, scope: 'dest' });
    expect(await claimWaTest(db, { kind: 'send', actor: 'a1', dest: '+6281200000002' })).toEqual({ ok: true });
  });

  it('per admin: 5 per 10 menit', async () => {
    await reset();
    for (let i = 0; i < WA_LIMITS.sendPerActor.n; i++) expect((await claimWaTest(db, { kind: 'send', actor: 'solo', dest: `+62812000001${i}0` })).ok).toBe(true);
    expect(await claimWaTest(db, { kind: 'send', actor: 'solo', dest: '+6281299999999' })).toEqual({ ok: false, scope: 'actor' });
    expect((await claimWaTest(db, { kind: 'send', actor: 'lain', dest: '+6281299999999' })).ok).toBe(true);
  });

  it('global: 20 per jam lintas admin', async () => {
    await reset();
    for (let i = 0; i < WA_LIMITS.sendGlobal.n; i++) expect((await claimWaTest(db, { kind: 'send', actor: `adm${i}`, dest: `+628130000${String(i).padStart(4, '0')}` })).ok).toBe(true);
    expect(await claimWaTest(db, { kind: 'send', actor: 'baru', dest: '+6281399999999' })).toEqual({ ok: false, scope: 'global' });
  });

  it('batas bertahan setelah "restart" (koneksi/instance baru) dan jendela waktu bergeser', async () => {
    await reset();
    const to = '+6281200000009';
    await claimWaTest(db, { kind: 'send', actor: 'x', dest: to });
    await claimWaTest(db, { kind: 'send', actor: 'x', dest: to });
    const db2 = mkDb(); // instance lain, state hanya di DB
    expect(await claimWaTest(db2, { kind: 'send', actor: 'y', dest: to })).toEqual({ ok: false, scope: 'dest' });
    await pool.query(`UPDATE wa_test_sends SET at = now() - interval '61 minutes'`);
    expect((await claimWaTest(db2, { kind: 'send', actor: 'y', dest: to })).ok).toBe(true);
  });

  it('klaim paralel tidak melampaui batas (kunci advisory)', async () => {
    await reset();
    const rs = await Promise.all(Array.from({ length: 8 }, () => claimWaTest(db, { kind: 'send', actor: 'par', dest: '+6281200000077' })));
    expect(rs.filter((r) => r.ok)).toHaveLength(WA_LIMITS.sendPerDest.n);
  });

  it('uji koneksi: 10 per 10 menit per admin; tidak menghabiskan kuota pesan uji', async () => {
    await reset();
    for (let i = 0; i < WA_LIMITS.connPerActor.n; i++) expect((await claimWaTest(db, { kind: 'conn', actor: 'c1' })).ok).toBe(true);
    expect(await claimWaTest(db, { kind: 'conn', actor: 'c1' })).toEqual({ ok: false, scope: 'actor' });
    expect((await claimWaTest(db, { kind: 'send', actor: 'c1', dest: '+6281200000055' })).ok).toBe(true);
  });

  it('tabel tidak menyimpan nomor mentah', async () => {
    await reset();
    await claimWaTest(db, { kind: 'send', actor: 'p', dest: '+6281234567890' });
    const rows = (await pool.query(`SELECT * FROM wa_test_sends`)).rows;
    expect(JSON.stringify(rows)).not.toContain('81234567890');
  });
});
