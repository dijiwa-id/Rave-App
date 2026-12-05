// Integrasi Saweria (#51): webhook publik, idempotensi, tanda tangan, ambang minimal, sensor, studio & overlay. Postgres ASLI.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saweriaSignatureOf } from '@rave/domain/saweria';
import { migrate, settings, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { overlayToken, saweriaRoutes } from './saweria.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const KEY = 'stream-key-rahasia-123';

describe.skipIf(!PG_URL)('live: saweran Saweria (Postgres asli)', () => {
  const schema = `sw_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const ORG = uuidv7();
  const OTHER_ORG = uuidv7();
  const USER = uuidv7();
  const STREAM = uuidv7();
  let token = '';

  const owner = () => authAs({ sub: USER, orgs: [{ id: ORG, type: 'ARTIST', role: 'OWNER' }] } as any);
  const stranger = () => authAs({ sub: uuidv7(), orgs: [{ id: OTHER_ORG, type: 'ARTIST', role: 'OWNER' }] } as any);
  const donation = (o: Partial<{ id: string; amount_raw: number; donator_name: string; message: string }> = {}) => ({
    version: '2022.01',
    id: o.id ?? uuidv7(),
    amount_raw: o.amount_raw ?? 50_000,
    donator_name: o.donator_name ?? 'Budi',
    donator_email: 'budi@example.com',
    message: o.message ?? 'Semangat manggungnya!',
  });
  const hook = (body: any, sig?: string | null, tk = token) =>
    app.inject({
      method: 'POST',
      url: `/v1/webhooks/saweria/${tk}`,
      headers: sig === null ? {} : { 'saweria-callback-signature': sig ?? saweriaSignatureOf(body, KEY) },
      payload: body,
    });
  const tips = async () => (await pool.query(`SELECT * FROM chat_messages WHERE stream_id=$1 AND message_type='TIP_ALERT' ORDER BY id`, [STREAM])).rows;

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
    app = await testApp(async (a) => {
      await saweriaRoutes(a, { db, name: 'live' } as unknown as ServiceContext);
    });
    await pool.query(
      `INSERT INTO streams (id, org_id, org_name, org_type, title, status, started_at, stream_key_hash, key_hint) VALUES ($1,$2,'Senja','ARTIST','Live uji','LIVE', now(), $3, 'abcd')`,
      [STREAM, ORG, 'h' + STREAM],
    );
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('studio: simpan tautan + kunci → webhook_url dibuat, kunci tersamar & terenkripsi di DB', async () => {
    const bad = await app.inject({ method: 'PUT', url: '/v1/live/studio/saweria', headers: await owner(), payload: { org_id: ORG, donation_url: 'https://evil.example/x', stream_key: KEY } });
    expect(bad.statusCode).toBe(400);
    const r = await app.inject({ method: 'PUT', url: '/v1/live/studio/saweria', headers: await owner(), payload: { org_id: ORG, donation_url: 'https://saweria.co/senjakolektif', stream_key: KEY } });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.configured).toBe(true);
    expect(j.webhook_url).toMatch(/\/v1\/webhooks\/saweria\/[\w-]{32}$/);
    expect(j.stream_key_hint).toMatch(/^\*+.{4}$/);
    expect(JSON.stringify(j)).not.toContain(KEY);
    token = j.webhook_url.split('/').pop();
    const row = (await pool.query(`SELECT stream_key_enc FROM saweria_integrations WHERE org_id=$1`, [ORG])).rows[0];
    expect(row.stream_key_enc).not.toContain(KEY);
  });

  it('studio: bukan anggota org → 403', async () => {
    expect((await app.inject({ method: 'GET', url: `/v1/live/studio/saweria?org_id=${ORG}`, headers: await stranger() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/v1/live/studio/saweria?org_id=${ORG}` })).statusCode).toBe(401);
  });

  it('webhook: tanda tangan salah/hilang → 401; token tak dikenal → 404; tidak ada alert tersimpan', async () => {
    const body = donation();
    expect((await hook(body, 'deadbeef')).statusCode).toBe(401);
    expect((await hook(body, null)).statusCode).toBe(401);
    expect((await hook(body, undefined, 'x'.repeat(32))).statusCode).toBe(404);
    expect((await hook(body, undefined, 'bukan token!')).statusCode).toBe(404);
    expect(await tips()).toHaveLength(0);
  });

  it('webhook: donasi sah → alert TIP_ALERT; kirim ulang id sama tidak menggandakan (idempotensi)', async () => {
    const body = donation({ id: 'tx-1' });
    const a = await hook(body);
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ ok: true, duplicate: false });
    const b = await hook(body);
    expect(b.json()).toMatchObject({ ok: true, duplicate: true });
    const rows = await tips();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: null, display_name: 'Budi', body: 'Semangat manggungnya!', message_type: 'TIP_ALERT' });
    expect(rows[0].meta).toMatchObject({ provider: 'SAWERIA', external_id: 'tx-1', amount_idr: 50000 });
  });

  it('webhook: di bawah ambang minimal diabaikan (200)', async () => {
    const r = await hook(donation({ amount_raw: 1000 }));
    expect(r.statusCode).toBe(200);
    expect(r.json().ignored).toBe('below_min');
    expect(await tips()).toHaveLength(1);
  });

  it('webhook: pesan berisi tautan/judi disensor, nominal & nama tetap tampil', async () => {
    const r = await hook(donation({ id: 'tx-sensor', message: 'main slot gacor di https://judi.example' }));
    expect(r.statusCode).toBe(200);
    const row = (await tips()).find((t) => t.meta.external_id === 'tx-sensor');
    expect(row.body).toBe('[Pesan disensor moderator]');
    expect(row.display_name).toBe('Budi');
    expect(row.meta.amount_idr).toBe(50000);
  });

  it('webhook: tidak ada siaran LIVE/INTERRUPTED → 200 diabaikan; fitur dimatikan → 200 diabaikan', async () => {
    await pool.query(`UPDATE streams SET status='ENDED', ended_at=now() WHERE id=$1`, [STREAM]);
    const r = await hook(donation({ id: 'tx-ended' }));
    expect(r.statusCode).toBe(200);
    expect(r.json().ignored).toBe('no_live');
    await pool.query(`UPDATE streams SET status='INTERRUPTED' WHERE id=$1`, [STREAM]);
    settings.apply({ 'live.saweria_enabled': false });
    expect((await hook(donation({ id: 'tx-off' }))).json().ignored).toBe('disabled');
    settings.apply({ 'live.saweria_enabled': true });
    expect((await hook(donation({ id: 'tx-int' }))).json().duplicate).toBe(false); // INTERRUPTED tetap menerima
  });

  it('studio: tes saweran masuk ke siaran aktif; ringkasan pasca-siaran mengecualikan tes', async () => {
    const t = await app.inject({ method: 'POST', url: '/v1/live/studio/saweria/test', headers: await owner(), payload: { org_id: ORG } });
    expect(t.statusCode).toBe(200);
    const sum = (await app.inject({ method: 'GET', url: `/v1/live/studio/streams/${STREAM}/tips`, headers: await owner() })).json();
    // tx-1 (50.000) + tx-sensor (50.000) + tx-int (50.000); tes Rp25.000 tidak dihitung
    expect(sum).toMatchObject({ tips: 3, donors: 1, total_idr: 150000 });
    expect(sum.overlay_url).toContain(`/live/overlay/${STREAM}?token=`);
    await pool.query(`UPDATE streams SET status='ENDED' WHERE id=$1`, [STREAM]);
    expect((await app.inject({ method: 'POST', url: '/v1/live/studio/saweria/test', headers: await owner(), payload: { org_id: ORG } })).statusCode).toBe(409);
  });

  it('overlay: token salah 403; panggilan pertama hanya penanda; alert baru muncul sesudahnya', async () => {
    expect((await app.inject({ method: 'GET', url: `/v1/live/overlay/${STREAM}/alerts?token=salah` })).statusCode).toBe(403);
    const first = (await app.inject({ method: 'GET', url: `/v1/live/overlay/${STREAM}/alerts?token=${overlayToken(STREAM)}` })).json();
    expect(first.data).toEqual([]);
    expect(first.last_id).toBeGreaterThan(0);
    await pool.query(`UPDATE streams SET status='LIVE' WHERE id=$1`, [STREAM]);
    await hook(donation({ id: 'tx-baru', amount_raw: 120_000, donator_name: 'Sari' }));
    const next = (await app.inject({ method: 'GET', url: `/v1/live/overlay/${STREAM}/alerts?token=${overlayToken(STREAM)}&after=${first.last_id}` })).json();
    expect(next.data).toHaveLength(1);
    expect(next.data[0]).toMatchObject({ donor_name: 'Sari', amount_idr: 120000 });
  });
});
