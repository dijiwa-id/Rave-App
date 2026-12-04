// Dasar royalti: stream lagu yang sama dari satu pendengar dalam sehari (WIB) melewati batas tidak dibayar (TRACK_REPEAT),
// tetap tercatat di analitik; alasan pengecualian & akun teratas dilaporkan ke Finance. Postgres ASLI (RAVE_PG_TEST_URL).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { periodRange } from '@rave/domain';
import { migrate, settings, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { asService, testApp } from '@rave/service-kit/testing';
import { analyticsRoutes } from './analytics.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('playback: pengecualian stream berulang di dasar royalti (Postgres asli)', () => {
  const schema = `rr_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const P = periodRange('2026-03');
  const T1 = uuidv7();
  const T2 = uuidv7();
  const ART = uuidv7();
  const U1 = uuidv7();
  const U2 = uuidv7();
  const U3 = uuidv7();
  const at = (day: number, i: number) => new Date(P.from.getTime() + day * 86_400_000 + 3600_000 + i * 60_000);
  const stream = (u: string, t: string, when: Date, suspicious = false) =>
    pool.query(
      `INSERT INTO qualified_streams (session_id, user_id, track_id, artist_id, city, played_ms, at, suspicious, fraud_reason, origin, played_at) VALUES ($1,$2,$3,$4,'Jakarta',35000,$5,$6,$7,'online',$5)`,
      [uuidv7(), u, t, ART, when, suspicious, suspicious ? 'RATE_LIMIT' : null],
    );
  const base = async () =>
    (await app.inject({ method: 'GET', url: `/internal/royalty/streams?from=${P.from.toISOString()}&to=${P.to.toISOString()}`, headers: await asService() })).json();

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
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
    settings.apply({ 'streaming.fraud_max_same_track_per_day': 10 });
    app = await testApp(async (a) => {
      await analyticsRoutes(a, { db, name: 'playback' } as unknown as ServiceContext);
    });
    // U1: 25 stream lagu T1 di hari yang sama (15 melewati batas 10) + 3 stream T2 → T2 aman.
    for (let i = 0; i < 25; i++) await stream(U1, T1, at(1, i));
    for (let i = 0; i < 3; i++) await stream(U1, T2, at(1, i));
    // U1 mendengar T1 lagi besoknya: hari baru → hitungan mulai ulang.
    for (let i = 0; i < 4; i++) await stream(U1, T1, at(2, i));
    // U2: wajar. U3: 2 stream ditandai fraud.
    for (let i = 0; i < 5; i++) await stream(U2, T1, at(1, i));
    for (let i = 0; i < 2; i++) await stream(U3, T1, at(3, i), true);
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('hanya N stream pertama per pendengar × lagu × hari yang dibayar; sisanya dikecualikan beserta alasannya', async () => {
    const r = await base();
    const n = (u: string, t: string) => r.rows.find((x: any) => x.user_id === u && x.track_id === t)?.n;
    expect(n(U1, T1)).toBe(14); // 10 (hari-1) + 4 (hari-2)
    expect(n(U1, T2)).toBe(3);
    expect(n(U2, T1)).toBe(5);
    expect(n(U3, T1)).toBeUndefined();
    expect(r.excluded.streams).toBe(17); // 15 berulang + 2 fraud
    expect(r.excluded.listeners).toBe(2); // U1, U3
    expect(r.excluded.by_reason).toEqual(expect.arrayContaining([{ reason: 'TRACK_REPEAT', streams: 15, listeners: 1 }, { reason: 'RATE_LIMIT', streams: 2, listeners: 1 }]));
    expect(r.excluded.top[0]).toMatchObject({ user_id: U1, reason: 'TRACK_REPEAT', streams: 15 });
    // Kota (pembagi royalti per kota) mengikuti basis yang sama.
    expect(r.cities.find((c: any) => c.track_id === T1)?.n).toBe(19);
  });
});
