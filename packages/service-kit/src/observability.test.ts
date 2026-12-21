import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { errorHandler, HttpError } from './errors.js';
import { buildEvent, flushErrorReports, initErrorReporting, parseDsn, reportError } from './error-report.js';
import { installObservability } from './metrics.js';
import { currentRequestId, genRequestId } from './request-context.js';
import { scrubQuery, scrubString, scrubUrl, scrubValue } from './scrub.js';
import { logSerializers } from './log-serializers.js';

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
// Batas berbasis waktu (bukan jumlah putaran): di mesin berbeban kirim error-report bisa lambat; kegagalan tetap tertangkap
// oleh expect sesudahnya. Timeout tes dinaikkan ke 30 dtk agar menunggu ini tidak dipotong timeout bawaan 5 dtk.
const wait = async (f: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; !f() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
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

describe('log: url permintaan', () => {
  it('scrubUrl: query sensitif disamarkan, token path -> :tok, UUID & query biasa utuh', () => {
    const u = scrubUrl('/s/t/Ab3dEf6hIj9kLm2nOp5qRs8?code=123456&limit=20&email=u@e.com');
    expect(u).toContain('/s/t/:tok');
    expect(u).toContain('limit=20');
    expect(u).not.toMatch(/Ab3dEf6|123456|u@e\.com/);
    expect(scrubUrl('/v1/orders/0f9f6f3e-8c1a-4c52-9a43-123456789012')).toBe('/v1/orders/0f9f6f3e-8c1a-4c52-9a43-123456789012');
    expect(scrubUrl('/v1/x')).toBe('/v1/x');
  });
  it('logger Fastify memakai serializer: baris log tidak memuat query rahasia', async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'info', serializers: logSerializers, stream: { write: (l: string) => void lines.push(l) } } });
    app.get('/cb', async () => ({ ok: true }));
    await app.inject({ method: 'GET', url: '/cb?token=SECRETVALUE123&limit=3', headers: { authorization: 'Bearer abcdefghijkl', cookie: 'sid=zzz' } });
    await app.close();
    const all = lines.join('');
    expect(all).toContain('limit=3');
    expect(all).not.toMatch(/SECRETVALUE123|abcdefghijkl|sid=zzz/);
    const req = JSON.parse(lines.find((l) => l.includes('incoming request'))!).req;
    expect(Object.keys(req).sort()).toEqual(expect.arrayContaining(['host', 'method', 'remoteAddress', 'url']));
    expect(Object.keys(req)).not.toContain('headers');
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
    expect(ev.request.data).toBeUndefined(); // body tidak dikirim secara bawaan
  }, 30_000);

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
    expect((await open.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.9', headers: { 'x-forwarded-for': '10.0.0.1' } })).statusCode).toBe(404);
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

describe('scrub pola tambahan (S1)', () => {
  it.each([
    ['postgres://u:pw123@db:5432/x', 'pw123'],
    ['SB-Mid-server-AbCdEf123456', 'AbCdEf123456'],
    ['Mid-client-AbCdEf123456', 'AbCdEf123456'],
    ['re_AbCdEf1234567890xyz', 'AbCdEf1234567890'],
    ['GOCSPX-abcdefgh1234', 'abcdefgh1234'],
    ['ya29.a0AfH6SMBxxxxxx', 'a0AfH6SMB'],
    ['AKIAABCDEFGHIJKLMNOP', 'ABCDEFGHIJKLMNOP'],
    ['sk_live_abcdefgh1234', 'abcdefgh1234'],
    ['pk_test_abcdefgh1234', 'abcdefgh1234'],
    ['hubungi 081234567890 segera', '081234567890'],
    ['telp +6281234567890', '6281234567890'],
    ['nik 3174012345678901', '3174012345678901'],
    ['rek 12345678901', '12345678901'],
  ])('%s', (input, secret) => {
    expect(scrubString(input)).not.toContain(secret);
  });
  it('label penanda & teks biasa utuh', () => {
    expect(scrubString('postgres://u:pw@h/x')).toContain('://[redacted]@');
    expect(scrubString('nik 3174012345678901')).toContain('[id16]');
    expect(scrubString('rek 12345678901')).toContain('[num]');
    expect(scrubString('hubungi 081234567890')).toContain('[phone]');
    expect(scrubString('order 12345 selesai')).toBe('order 12345 selesai');
    // UUID tidak boleh dirusak aturan angka/telepon (regresi: segmen 12 digit jadi [num]/[phone]).
    expect(scrubString('user 01900000-0000-7000-8000-000000000005 gagal')).toBe('user 01900000-0000-7000-8000-000000000005 gagal');
    expect(scrubString('id 01900000-0000-7000-8000-081234567890')).toBe('id 01900000-0000-7000-8000-081234567890');
    // email berlokal-UUID tetap di-hash (UUID tidak dilindungi bila diikuti @).
    expect(scrubString('mail 01900000-0000-7000-8000-000000000005@x.id')).not.toContain('@x.id');
  });
  it('kunci PII baru', () => {
    const o = scrubValue({ phone: '1', whatsapp: '1', nik: '1', ktp: '1', npwp: '1', address: 'x', alamat: 'x', account_no: '1', rekening: '1', bank_name: 'x', holder: 'x', kyc_doc: 'x', birth_date: 'x', dob: 'x', selfie_url: 'x', title: 'ok' }) as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) expect(v, k).toBe(k === 'title' ? 'ok' : '[redacted]');
  });
});

describe('pg error, body, redirect, flush, request id', () => {
  it('error pg hanya kode/constraint/tabel', () => {
    const e = Object.assign(new Error('duplicate key value violates unique constraint; Key (email)=(x@y.id) already exists'), { code: '23505', severity: 'ERROR', constraint: 'users_email_key', table: 'users', detail: 'Key (email)=(x@y.id)' });
    const ev = buildEvent(e);
    expect(ev.exception.values[0]!.value).toBe('pg:23505 constraint=users_email_key table=users');
    expect(JSON.stringify(ev)).not.toContain('x@y.id');
  });
  it('body hanya bila SENTRY_SEND_BODY=1', () => {
    const req = { method: 'POST', url: '/x', routeOptions: { url: '/x' }, headers: {}, body: { title: 'ok', password: 'p' }, id: 'r' } as any;
    expect(buildEvent(new Error('x'), { req }).request!.data).toBeUndefined();
    process.env.SENTRY_SEND_BODY = '1';
    try {
      expect(buildEvent(new Error('x'), { req }).request!.data).toEqual({ title: 'ok', password: '[redacted]' });
    } finally {
      delete process.env.SENTRY_SEND_BODY;
    }
  });
  it('redirect tidak diikuti & flush menunggu kiriman', async () => {
    const hits: string[] = [];
    const other = createServer((q, r) => (hits.push('other'), r.end()));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const first = createServer((_q, r) => {
      hits.push('first');
      r.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/x` }).end();
    });
    await new Promise<void>((r) => first.listen(0, '127.0.0.1', () => r()));
    initErrorReporting('t', `http://k@127.0.0.1:${(first.address() as AddressInfo).port}/1`);
    reportError(new Error('redir'));
    await flushErrorReports(1000);
    expect(hits).toEqual(['first']);
    first.close();
    other.close();
    initErrorReporting('t', '');
  });
  it('genRequestId memvalidasi', () => {
    expect(genRequestId({ headers: { 'x-request-id': 'ok-1.2:3' } })).toBe('ok-1.2:3');
    expect(genRequestId({ headers: { 'x-request-id': 'bad id\n{x}' } })).toMatch(/^[0-9a-f-]{36}$/);
    expect(genRequestId({ headers: { 'x-request-id': 'a'.repeat(81) } })).toMatch(/^[0-9a-f-]{36}$/);
    expect(genRequestId({ headers: {} })).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('produksi tanpa METRICS_TOKEN → /metrics 404; header no-store; counter dropped', async () => {
    const a = Fastify({ logger: false });
    installObservability(a, { service: 's', metricsEnabled: true, nodeEnv: 'production' });
    await a.ready();
    expect((await a.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
    const b = Fastify({ logger: false });
    installObservability(b, { service: 's', metricsEnabled: true, metricsToken: 't', nodeEnv: 'production' });
    await b.ready();
    const r = await b.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer t' } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toContain('rave_metrics_series_dropped_total{service="s"} 0');
  });
});
