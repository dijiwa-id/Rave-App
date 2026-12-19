import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildWebEvent, flushErrorReports, initErrorReporting, parseBrowserStack, reportWebError } from './error-report.js';
import { errorHandler } from './errors.js';
import { installObservability, metricInc, metricObserve, resetCustomMetrics } from './metrics.js';

function capture(): Promise<{ server: Server; port: number; got: string[] }> {
  const got: string[] = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push(b);
      res.end('{}');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: (server.address() as AddressInfo).port, got })));
}

describe('metrik kustom', () => {
  afterEach(() => resetCustomMetrics());

  it('no-op sampai /metrics diaktifkan (tidak ada alokasi tanpa scraper)', async () => {
    metricInc('rave_x_total', 'x', { a: '1' });
    const app = Fastify({ logger: false });
    installObservability(app, { service: 's', metricsEnabled: true });
    await app.ready();
    const body = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(body).not.toContain('rave_x_total');
    await app.close();
  });

  it('counter & histogram dirender; kardinalitas dibatasi 300 deret per metrik', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 's', metricsEnabled: true });
    await app.ready();
    metricInc('rave_x_total', 'contoh', { a: '1' });
    metricInc('rave_x_total', 'contoh', { a: '1' });
    metricObserve('rave_y_ms', 'contoh', [10, 100], { k: 'v' }, 50);
    metricObserve('rave_y_ms', 'contoh', [10, 100], { k: 'v' }, 5);
    for (let i = 0; i < 400; i++) metricInc('rave_card_total', 'x', { id: String(i) });
    const body = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(body).toContain('rave_x_total{service="s",a="1"} 2');
    expect(body).toContain('rave_y_ms_bucket{service="s",k="v",le="10"} 1');
    expect(body).toContain('rave_y_ms_bucket{service="s",k="v",le="100"} 2');
    expect(body).toContain('rave_y_ms_count{service="s",k="v"} 2');
    expect(body.match(/^rave_card_total\{/gm)).toHaveLength(300);
    expect(body).toContain('rave_metrics_custom_dropped_total{service="s"} 100');
    await app.close();
  });

  it('alur bisnis: checkout/webhook/playback dihitung per hasil dari pola rute', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 'ticketing', metricsEnabled: true });
    app.setErrorHandler(errorHandler);
    let n = 0;
    app.post('/v1/ticketing/orders', async (_req, reply) => (++n === 1 ? { ok: true } : n === 2 ? reply.status(409).send({}) : reply.status(500).send({})));
    app.get('/v1/ticketing/orders', async () => ({})); // GET bukan alur checkout
    await app.ready();
    for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: '/v1/ticketing/orders', payload: {} });
    await app.inject({ method: 'GET', url: '/v1/ticketing/orders' });
    const body = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    for (const o of ['ok', 'client_error', 'server_error']) expect(body).toContain(`rave_business_flow_total{service="ticketing",flow="ticket_checkout",outcome="${o}"} 1`);
    expect(body).not.toMatch(/flow="ticket_checkout",outcome="ok"\} 2/);
    await app.close();
  });
});

describe('error web', () => {
  afterEach(() => initErrorReporting('test', ''));

  it('parseBrowserStack: Chrome & Firefox; origin dan query dibuang', () => {
    const chrome = parseBrowserStack('Error: x\n    at fn (https://rave.example/assets/index-abc.js?v=SECRET:10:20)\n    at https://rave.example/assets/a.js:1:2');
    expect(JSON.stringify(chrome)).not.toMatch(/SECRET|rave\.example/);
    expect(chrome!.frames.at(-1)).toMatchObject({ function: 'fn', filename: '/assets/index-abc.js', lineno: 10, colno: 20 });
    const ff = parseBrowserStack('fn@https://rave.example/assets/b.js:3:4');
    expect(ff!.frames[0]).toMatchObject({ filename: '/assets/b.js', lineno: 3, colno: 4 });
    expect(parseBrowserStack(undefined)).toBeUndefined();
  });

  it('buildWebEvent: scrub ulang di server (klien tak tepercaya) & tanpa request/user/IP', () => {
    const ev: any = buildWebEvent({
      source: 'onerror',
      type: 'TypeError',
      message: 'gagal untuk budi@contoh.id token Bearer abcdefghijkl hp 081234567890',
      stack: 'TypeError: x\n    at f (https://h/a.js?t=Z:1:1)',
      route: '/s/t/Ab3dEf6hIj9lMn2pQr5tUv8x?token=abc',
      release: '0.5.0',
    });
    const raw = JSON.stringify(ev);
    for (const bad of ['budi@contoh.id', 'abcdefghijkl', '081234567890', 'token=abc', 'Ab3dEf6hIj9lMn2pQr5tUv8x']) expect(raw).not.toContain(bad);
    expect(ev.platform).toBe('javascript');
    expect(ev.transaction).toBe('/s/t/:id');
    expect(ev.request).toBeUndefined();
    expect(ev.user).toBeUndefined();
  });

  it('M2: path relatif ber-query/fragmen, URL absolut & nama berkas di stack dibersihkan di server; tag web-unverified', () => {
    const ev: any = buildWebEvent({
      source: 'unhandledrejection',
      type: 'TypeError',
      message: 'Failed to fetch /v1/x?code=123456 lalu https://h.example/v1/a/b/c?token=SEC#frag dan /s/t/abc#TOKENFRAG',
      stack: 'TypeError: x\n    at f (https://h/assets/a-081234567890.js:1:1)',
      route: '/app',
    });
    const raw = JSON.stringify(ev);
    for (const bad of ['123456', 'SEC', 'TOKENFRAG', 'code=', 'token=', 'h.example', '081234567890']) expect(raw).not.toContain(bad);
    expect(ev.exception.values[0].value).toContain('Failed to fetch /v1/x');
    expect(ev.tags).toMatchObject({ source: 'web-unverified', kind: 'unhandledrejection' });
  });

  it('reportWebError: tanpa DSN false; dengan DSN terkirim, dedupe & cap laju terpisah', async () => {
    const input = { source: 'onerror' as const, type: 'Error', message: 'boom', route: '/app' };
    expect(reportWebError(input)).toBe(false);
    const cap = await capture();
    try {
      initErrorReporting('platform', `http://k@127.0.0.1:${cap.port}/9`);
      expect(reportWebError(input)).toBe(true);
      expect(reportWebError(input)).toBe(false); // dedupe 60 dtk
      let sent = 0;
      for (let i = 0; i < 30; i++) if (reportWebError({ ...input, message: `m${i}` })) sent++;
      expect(sent).toBe(9); // total 10/mnt (1 + 9)
      await flushErrorReports(2000);
      expect(cap.got).toHaveLength(10);
    } finally {
      cap.server.close();
    }
  });
});
