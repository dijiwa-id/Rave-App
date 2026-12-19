// Laporan Streaming: estimasi egress per kualitas dari sesi putar (Postgres ASLI, RAVE_PG_TEST_URL).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { reportRoutes } from './reports.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('playback: laporan estimasi egress (Postgres asli)', () => {
  const schema = `er_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const U1 = uuidv7();
  const U2 = uuidv7();
  const H = 3_600_000;
  const ses = (user: string | null, quality: string, label: string, playedMs: number, preview = false) =>
    pool.query(
      `INSERT INTO sessions (id, user_id, track_id, artist_id, quality, codec_label, preview_only, audio_url, duration_ms, max_played_ms, expires_at)
       VALUES ($1,$2,$3,$3,$4,$5,$6,'u',0,$7, now() + interval '1 hour')`,
      [uuidv7(), user, uuidv7(), quality, label, preview, playedMs],
    );

  beforeAll(async () => {
    // Panggilan antar-service (iam/catalog) tidak ada di tes ini: gagalkan seketika. Tanpa ini hasilnya bergantung lingkungan —
    // port yang tak berpendengar bisa langsung ditolak (cepat) atau menggantung sampai timeout 5 dtk (sandbox/firewall/WSL).
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed (tes: service lain tidak ada)'); });
    pool = new pg.Pool({ connectionString: PG_URL, max: 3, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => fn(pool),
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    app = await testApp(async (a) => {
      await reportRoutes(a, { db, name: 'playback' } as unknown as ServiceContext);
    });
    await ses(U1, 'normal', 'AAC 160', 10 * H); // 10 jam × 0,072 GB = 0,72 GB
    await ses(U2, 'lossless', 'FLAC 16/44.1', 2 * H); // 2 jam × ≈0,38 GB
    await ses(null, 'normal', 'AAC 160', 5 * H, true); // pratinjau tamu tidak dihitung
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('KPI & tabel egress per kualitas; pratinjau tamu dikecualikan; hanya Super Admin', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/admin/reports/streaming', headers: await authAs({ sub: U1, roles: ['fan'] }) })).statusCode).toBe(403);
    const sa = await authAs({ sub: uuidv7(), roles: ['superadmin', 'admin'] });
    const res = await app.inject({ method: 'GET', url: '/v1/admin/reports/streaming', headers: sa });
    expect(res.statusCode, res.body).toBe(200);
    const r = res.json();
    const kpi = (re: RegExp) => r.kpis.find((k: any) => re.test(k.label.id));
    const gb = (kpi(/Estimasi egress/).value as number) / 1e9;
    expect(gb).toBeGreaterThan(1.4);
    expect(gb).toBeLessThan(1.6); // 0,72 + 2 × (16×44,1×2×0,6/8 kbps…) ≈ 0,72 + 0,76
    expect(kpi(/per pendengar/).value).toBe(Math.round((gb * 1e9) / 2));
    expect(kpi(/Lossless/).value).toBeGreaterThan(40);
    const rows = r.extra_tables[0].rows;
    expect(rows.map((x: any) => x.quality)).toEqual(expect.arrayContaining(['normal', 'lossless']));
    expect(rows.find((x: any) => x.quality === 'normal').hours).toBe(10); // 5 jam pratinjau tidak ikut
    expect(rows.reduce((a: number, x: any) => a + x.share, 0)).toBeCloseTo(100, 3);
  });
});
