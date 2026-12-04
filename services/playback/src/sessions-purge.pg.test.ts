// Purge sesi pemutaran lama (Postgres ASLI, RAVE_PG_TEST_URL): hanya sesi kedaluwarsa > 45 hari yang dihapus, per batch.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type Db } from '@rave/service-kit';
import { purgeSessions, SESSIONS_RETENTION_DAYS } from './retention.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DAY = 86_400_000;

describe.skipIf(!PG_URL)('playback: purge sessions (Postgres asli)', () => {
  const schema = `sp_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const now = new Date();
  const ins = (ageDays: number, user: string | null = null) =>
    pool.query(
      `INSERT INTO sessions (id, user_id, track_id, artist_id, quality, codec_label, audio_url, expires_at, created_at) VALUES ($1,$2,$3,$3,'hi','aac','u',$4,$4)`,
      [uuidv7(), user, uuidv7(), new Date(now.getTime() - ageDays * DAY)],
    );
  const count = async () => (await pool.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0].n as number;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${schema},public` });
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
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('menghapus sesi lebih tua dari retensi (per batch, beberapa putaran) dan menyisakan yang baru', async () => {
    for (let i = 0; i < 7; i++) await ins(SESSIONS_RETENTION_DAYS + 5 + i); // lama (anonim & ber-user)
    await ins(SESSIONS_RETENTION_DAYS + 3, uuidv7());
    await ins(SESSIONS_RETENTION_DAYS - 1); // masih dalam retensi
    await ins(1);
    expect(await count()).toBe(10);
    expect(await purgeSessions(db, now, { batch: 3, rounds: 1 })).toBe(3); // dibatasi batch×putaran
    expect(await purgeSessions(db, now, { batch: 3 })).toBe(5); // sisa lama habis; berhenti saat batch tak penuh
    expect(await count()).toBe(2);
    expect(await purgeSessions(db, now)).toBe(0); // idempoten
  });
});
