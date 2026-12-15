import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { errorHandler, HttpError } from './errors.js';
import { initErrorReporting, parseDsn, reportError } from './error-report.js';
import { installObservability } from './metrics.js';
import { currentRequestId } from './request-context.js';
import { scrubQuery, scrubString, scrubValue } from './scrub.js';

function capture(): Promise<{ server: Server; port: number; got: { headers: any; body: string }[] }> {
  const got: { headers: any; body: string }[] = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body: b });
      res.end('{}');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: (server.address() as AddressInfo).port, got })));
}
const wait = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
};

describe('scrub', () => {
  it('menyembunyikan kunci sensitif, meng-hash email, memotong token', () => {
    const o = scrubValue({ password: 'x', otp: '123456', code: '9', server_key: 'k', card_number: '4111', email: 'a@b.id', note: 'hubungi a@b.id', jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh', name: 'Budi' }) as any;
    const s = JSON.stringify(o);
    for (const bad of ['"x"', '123456', '4111', 'a@b.id', 'eyJhbGci']) expect(s).not.toContain(bad);
    expect(o.name).toBe('Budi');
    expect(o.email).toMatch(/^email:[0-9a-f]{10}$/);
    expect(o.email).toBe(scrubValue({ email: 'A@b.id ' }) && (scrubValue({ email: 'A@B.id' }) as any).email); // stabil & tidak peka huruf
  });
  it('query & Bearer', () => {
    expect(scrubQuery('token=abc&x=1&email=u@e.com')).not.toMatch(/abc|u@e\.com/);
    expect(scrubQuery('token=abc&x=1')).toContain('x=1');
    expect(scrubString('Bearer abcdefghijkl')).toBe('Bearer [redacted]');
  });
});

describe('parseDsn', () => {
  it('menyusun endpoint envelope', () => {
    expect(parseDsn('https://key@glitch.example.com/12')?.endpoint).toBe('https://glitch.example.com/api/12/envelope/');
    expect(parseDsn('http://k@h:9000/sub/3')?.endpoint).toBe('http://h:9000/sub/api/3/envelope/');
    expect(parseDsn('bukan-dsn')).toBeNull();
  });
});

describe('pelapor error', () => {
  let cap: Awaited<ReturnType<typeof capture>>;
  afterEach(() => {
    cap?.server.close();
    initErrorReporting('test', '');
  });

  it('5xx terkirim ter-scrub; 4xx dan tanpa DSN tidak', async () => {
    cap = await capture();
    initErrorReporting('catalog', `http://pubkey@127.0.0.1:${cap.port}/7`);
    const app = Fastify({ logger: false, genReqId: (r) => String(r.headers['x-request-id'] ?? 'gen') });
    installObservability(app, { service: 'catalog', metricsEnabled: false });
    app.setErrorHandler(errorHandler);
    app.post('/v1/things/:id', async () => {
      throw new Error('gagal untuk user rahasia@contoh.id');
    });
    app.get('/v1/bad', async () => {
      throw new HttpError(400, 'Bad Request', 'x');
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/v1/bad' });
    const r = await app.inject({
      method: 'POST',
      url: '/v1/things/abc?token=SECRETQ&page=2',
      headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh', cookie: 'sid=COOKIEVAL', 'x-request-id': 'req-123' },
      payload: { password: 'hunter2', otp: '654321', email: 'rahasia@contoh.id', title: 'ok' },
    });
    expect(r.statusCode).toBe(500);
    await wait(() => cap.got.length > 0);
    expect(cap.got).toHaveLength(1); // hanya 5xx
    const raw = cap.got[0]!.body;
    for (const bad of ['SECRETQ', 'COOKIEVAL', 'hunter2', '654321', 'rahasia@contoh.id', 'eyJhbGci']) expect(raw).not.toContain(bad);
    expect(cap.got[0]!.headers['x-sentry-auth']).toContain('sentry_key=pubkey');
    const ev = JSON.parse(raw.split('\n')[2]!);
    expect(ev.tags).toMatchObject({ service: 'catalog', request_id: 'req-123', status: 500 });
    expect(ev.request.url).toBe('/v1/things/:id');
    expect(ev.request.query_string).toContain('page=2');
    expect(ev.release).toBeTruthy();
    expect(ev.request.data.title).toBe('ok');
  });

  it('tanpa DSN: no-op', async () => {
    cap = await capture();
    initErrorReporting('catalog', '');
    reportError(new Error('x'));
    await new Promise((r) => setTimeout(r, 100));
    expect(cap.got).toHaveLength(0);
  });
});

describe('/metrics & request_id', () => {
  it('nonaktif secara bawaan → 404', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 's', metricsEnabled: false });
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
  });

  it('menghitung per pola rute, bukan URL mentah; lag, RSS, pool', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 'catalog', metricsEnabled: true, pool: { totalCount: 3, idleCount: 2, waitingCount: 1 } as any });
    app.get('/v1/items/:id', async () => ({ ok: true }));
    app.get('/boom', async () => {
      throw new HttpError(503, 'x', 'y');
    });
    app.setErrorHandler(errorHandler);
    await app.ready();
    for (const id of ['a', 'b', 'c']) await app.inject({ method: 'GET', url: `/v1/items/${id}` });
    await app.inject({ method: 'GET', url: '/boom' });
    await app.inject({ method: 'GET', url: '/tidak-ada-1' });
    await app.inject({ method: 'GET', url: '/tidak-ada-2' });
    const r = await app.inject({ method: 'GET', url: '/metrics' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/plain');
    const t = r.body;
    expect(t).toContain('rave_http_requests_total{service="catalog",method="GET",route="/v1/items/:id",status="200"} 3');
    expect(t).toContain('route="/boom",status="503"} 1');
    expect(t).toContain('route="unmatched",status="404"} 2');
    expect(t).not.toMatch(/items\/a|tidak-ada/);
    expect(t).toMatch(/rave_http_request_duration_seconds_bucket\{[^}]*route="\/v1\/items\/:id"[^}]*le="\+Inf"\} 3/);
    expect(t).toMatch(/rave_process_resident_memory_bytes\{service="catalog"\} \d+/);
    expect(t).toContain('rave_eventloop_lag_p99_seconds');
    expect(t).toContain('rave_db_pool_total{service="catalog"} 3');
    expect(t).toContain('rave_db_pool_waiting{service="catalog"} 1');
    expect(t).not.toContain('route="/metrics"');
    await app.close();
  });

  it('token: wajib bila METRICS_TOKEN; tanpa token hanya IP privat', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 's', metricsEnabled: true, metricsToken: 'tok-123' });
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer salah' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer tok-123' } })).statusCode).toBe(200);
    await app.close();

    const open = Fastify({ logger: false });
    installObservability(open, { service: 's', metricsEnabled: true });
    await open.ready();
    expect((await open.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.9' })).statusCode).toBe(404);
    expect((await open.inject({ method: 'GET', url: '/metrics', remoteAddress: '172.18.0.5' })).statusCode).toBe(200);
    await open.close();
  });

  it('request_id tersedia di async-context handler', async () => {
    const app = Fastify({ logger: false, genReqId: (r) => String(r.headers['x-request-id'] ?? 'gen') });
    installObservability(app, { service: 's', metricsEnabled: false });
    app.get('/x', async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { id: currentRequestId() };
    });
    await app.ready();
    const r = await app.inject({ method: 'GET', url: '/x', headers: { 'x-request-id': 'abc-1' } });
    expect(r.json()).toEqual({ id: 'abc-1' });
  });
});
