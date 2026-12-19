// Webhook status WhatsApp (Meta): handshake, tanda tangan, idempotensi, urutan status (Postgres ASLI, RAVE_PG_TEST_URL).
import { createHmac } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { errorHandler, invalidateIntegration, migrate, setIntegrationLoader, uuidv7, type Db } from '@rave/service-kit';
import { dedupeEvents, waStatusRetentionJob, waWebhookRoutes } from './wa-webhook.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const SECRET = 'app-secret-uji';
const VERIFY = 'verify-token-uji';
const sign = (body: string, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
const payload = (...statuses: object[]) => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', statuses } }] }] });
const st = (id: string, status: string, ts: number, extra: object = {}) => ({ id, status, timestamp: String(ts), recipient_id: '6281234567890', ...extra });

describe('dedupeEvents', () => {
  it('satu baris per wamid dengan peringkat tertinggi', () => {
    const mk = (status: any) => ({ wamid: 'a', status, at: '', recipient: null, errorCode: null, errorTitle: null });
    expect(dedupeEvents([mk('sent'), mk('read'), mk('delivered')]).map((e) => e.status)).toEqual(['read']);
  });
});

describe.skipIf(!PG_URL)('notification: webhook WhatsApp (Postgres asli)', () => {
  const schema = `wa_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: ReturnType<typeof Fastify>;
  const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
  const post = (body: string, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/v1/webhooks/whatsapp', headers: { 'content-type': 'application/json', ...headers }, payload: body });
  const row = async (id: string) => (await q(`SELECT * FROM wa_message_status WHERE wamid=$1`, [id]))[0];
  let integration: any;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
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
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    integration = { kind: 'whatsapp', provider: 'meta', config: { WA_PHONE_NUMBER_ID: '1' }, secrets: { WA_ACCESS_TOKEN: 't', WA_APP_SECRET: SECRET, WA_VERIFY_TOKEN: VERIFY }, updated_at: '' };
    setIntegrationLoader(async () => integration);
    invalidateIntegration();
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await waWebhookRoutes(app, { db } as any);
    await app.ready();
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });

  it('GET handshake: token benar → challenge teks polos; token salah/mode salah/provider bukan meta → 403', async () => {
    const url = (t: string, mode = 'subscribe') => `/v1/webhooks/whatsapp?hub.mode=${mode}&hub.verify_token=${t}&hub.challenge=12345`;
    const ok = await app.inject({ method: 'GET', url: url(VERIFY) });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('12345');
    expect(ok.headers['content-type']).toContain('text/plain');
    expect((await app.inject({ method: 'GET', url: url('salah') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: url(VERIFY, 'unsubscribe') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/webhooks/whatsapp' })).statusCode).toBe(403);
    const keep = integration;
    integration = { ...keep, provider: 'webhook', secrets: {} };
    invalidateIntegration();
    expect((await app.inject({ method: 'GET', url: url(VERIFY) })).statusCode).toBe(403);
    integration = { ...keep, secrets: { ...keep.secrets, WA_VERIFY_TOKEN: undefined } };
    invalidateIntegration();
    expect((await app.inject({ method: 'GET', url: url('') })).statusCode).toBe(403);
    integration = keep;
    invalidateIntegration();
  });

  it('GET handshake: parameter ganda (array) / challenge berkarakter aneh → 403, bukan 500', async () => {
    const base = '/v1/webhooks/whatsapp';
    const dup = await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1` });
    expect(dup.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.verify_token=${VERIFY}&hub.challenge=1` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1&hub.challenge=2` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=${encodeURIComponent('<script>x</script>')}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=${'a'.repeat(201)}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${base}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=abc-1.2_3` })).body).toBe('abc-1.2_3');
  });

  it('batch dengan timestamp rusak tetap diproses seluruhnya (200)', async () => {
    const body = payload(st('wamid.TS1', 'sent', 0, { timestamp: 'bukan-angka' }), st('wamid.TS2', 'delivered', 1766100000), st('wamid.TS3', 'read', 0, { timestamp: '1e30' }));
    const r = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(r.statusCode).toBe(200);
    expect(r.json().processed).toBe(3);
    expect((await row('wamid.TS1')).status).toBe('sent');
    expect((await row('wamid.TS3')).status).toBe('read');
  });

  it('judul galat dengan nomor disamarkan sebelum disimpan (status & deliveries.last_error)', async () => {
    const nid = uuidv7();
    await q(`INSERT INTO notifications (id, user_id, category, title, body) VALUES ($1,$2,'event','T','B')`, [nid, uuidv7()]);
    const d = (await q(`INSERT INTO deliveries (notification_id, channel, status, provider, provider_ref) VALUES ($1,'whatsapp','SENT','meta','wamid.PII') RETURNING id`, [nid]))[0].id;
    const body = payload(st('wamid.PII', 'failed', 1766100020, { errors: [{ code: 131026, title: 'Nomor 6281234567890 tidak punya WhatsApp' }] }));
    expect((await post(body, { 'x-hub-signature-256': sign(body) })).statusCode).toBe(200);
    expect(JSON.stringify(await row('wamid.PII'))).not.toContain('6281234567890');
    expect((await q(`SELECT last_error FROM deliveries WHERE id=$1`, [d]))[0].last_error).not.toContain('6281234567890');
  });

  it('POST tanpa/salah tanda tangan → 401 dan tidak menulis apa pun', async () => {
    const body = payload(st('wamid.NOSIG', 'delivered', 1766100000));
    expect((await post(body)).statusCode).toBe(401);
    expect((await post(body, { 'x-hub-signature-256': sign(body, 'lain') })).statusCode).toBe(401);
    expect((await post(body, { 'x-hub-signature-256': sign(body + ' ') })).statusCode).toBe(401);
    expect(await row('wamid.NOSIG')).toBeUndefined();
  });

  it('tanpa app secret terkonfigurasi → 401 (gagal tertutup, bukan menerima semua)', async () => {
    const keep = integration;
    integration = { ...keep, secrets: { WA_ACCESS_TOKEN: 't' } };
    invalidateIntegration();
    const body = payload(st('wamid.NOSECRET', 'sent', 1766100000));
    expect((await post(body, { 'x-hub-signature-256': sign(body, '') })).statusCode).toBe(401);
    integration = keep;
    invalidateIntegration();
  });

  it('status tercatat; penerima termasking; tidak ada isi pesan', async () => {
    const body = payload(st('wamid.A', 'sent', 1766100000), st('wamid.A', 'delivered', 1766100005));
    const r = await post(body, { 'x-hub-signature-256': sign(body) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, processed: 1 });
    const a = await row('wamid.A');
    expect(a).toMatchObject({ status: 'delivered', recipient_masked: '*********7890' });
    expect(JSON.stringify(a)).not.toContain('6281234567890');
  });

  it('replay payload identik idempoten; status tidak mundur oleh event terlambat', async () => {
    const del = payload(st('wamid.B', 'read', 1766100010));
    for (let i = 0; i < 3; i++) expect((await post(del, { 'x-hub-signature-256': sign(del) })).statusCode).toBe(200);
    const late = payload(st('wamid.B', 'delivered', 1766100005), st('wamid.B', 'sent', 1766100000));
    expect((await post(late, { 'x-hub-signature-256': sign(late) })).statusCode).toBe(200);
    expect((await q(`SELECT count(*)::int AS n FROM wa_message_status WHERE wamid='wamid.B'`))[0].n).toBe(1);
    expect((await row('wamid.B')).status).toBe('read');
  });

  it('failed asinkron: menyimpan kode galat dan menandai baris antrean SENT (provider meta) menjadi FAILED', async () => {
    const nid = uuidv7();
    await q(`INSERT INTO notifications (id, user_id, category, title, body) VALUES ($1,$2,'event','T','B')`, [nid, uuidv7()]);
    const other = (await q(`INSERT INTO deliveries (notification_id, channel, status, provider, provider_ref) VALUES ($1,'whatsapp','SENT','log','wamid.F') RETURNING id`, [nid]))[0].id;
    const d = (await q(`INSERT INTO deliveries (notification_id, channel, status, provider, provider_ref) VALUES ($1,'whatsapp','SENT','meta','wamid.F') RETURNING id`, [nid]))[0].id;
    const body = payload(st('wamid.F', 'failed', 1766100020, { errors: [{ code: 131026, title: 'Message undeliverable' }] }));
    expect((await post(body, { 'x-hub-signature-256': sign(body) })).statusCode).toBe(200);
    expect(await row('wamid.F')).toMatchObject({ status: 'failed', error_code: 131026 });
    const dd = (await q(`SELECT status, last_error FROM deliveries WHERE id=$1`, [d]))[0];
    expect(dd.status).toBe('FAILED');
    expect(dd.last_error).toContain('131026');
    expect((await q(`SELECT status FROM deliveries WHERE id=$1`, [other]))[0].status).toBe('SENT');
  });

  it('bertanda tangan sah tetapi bukan JSON / tanpa statuses → 200 diabaikan (Meta tidak mengulang)', async () => {
    const junk = '<xml/>';
    expect((await post(junk, { 'x-hub-signature-256': sign(junk) })).json()).toEqual({ ok: true, ignored: true });
    const msg = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ text: { body: 'rahasia' } }] } }] }] });
    expect((await post(msg, { 'x-hub-signature-256': sign(msg) })).json()).toEqual({ ok: true, processed: 0 });
  });

  it('retensi menghapus status > 30 hari saja', async () => {
    await q(`INSERT INTO wa_message_status (wamid,status,status_rank,status_at,updated_at) VALUES ('wamid.OLD','sent',1,now(),now() - interval '31 days')`);
    await waStatusRetentionJob.run({ db } as any);
    expect(await row('wamid.OLD')).toBeUndefined();
    expect(await row('wamid.A')).toBeDefined();
  });

  it('/internal/whatsapp/stats menolak tanpa token service', async () => {
    expect((await app.inject({ method: 'GET', url: '/internal/whatsapp/stats' })).statusCode).toBe(401);
  });
});
