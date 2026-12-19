import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { SETTINGS_BY_KEY } from '@rave/domain/settings';
import { errorHandler, flushErrorReports, initErrorReporting, installObservability, resetCustomMetrics, settings } from '@rave/service-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingest, telemetryBody, telemetryRoutes, vitalRating } from './telemetry.js';

async function build() {
  const app = Fastify({ logger: false });
  installObservability(app, { service: 'platform', metricsEnabled: true });
  app.setErrorHandler(errorHandler);
  await telemetryRoutes(app);
  await app.ready();
  return app;
}
const post = (app: Awaited<ReturnType<typeof build>>, events: unknown[]) =>
  app.inject({ method: 'POST', url: '/v1/platform/telemetry', headers: { 'content-type': 'application/json' }, payload: { v: 1, events } });
const metrics = async (app: Awaited<ReturnType<typeof build>>) => (await app.inject({ method: 'GET', url: '/metrics' })).body;

const VITAL = { t: 'vital', name: 'LCP', value: 3100, route: '/app/artist/:idOrSlug' };
const ERR = { t: 'error', source: 'onerror', type: 'TypeError', message: 'x is undefined', route: '/app', stack: 'TypeError: x\n    at f (/assets/a.js:1:2)' };

describe('registri pengaturan observabilitas', () => {
  it('mati bawaan, publik (web membacanya), sampling 0..100', () => {
    for (const k of ['observability.web_rum_enabled', 'observability.web_errors_enabled']) {
      const d = SETTINGS_BY_KEY[k] as any;
      expect([d.default, d.public, d.type]).toEqual([false, true, 'boolean']);
    }
    const s = SETTINGS_BY_KEY['observability.web_rum_sample_percent'] as any;
    expect([s.default, s.min, s.max, s.public]).toEqual([10, 0, 100, true]);
  });
});

describe('skema & rating', () => {
  it('menolak payload liar / kelewat besar / event tak dikenal', () => {
    expect(telemetryBody.safeParse({ v: 1, events: [VITAL] }).success).toBe(true);
    expect(telemetryBody.safeParse({ v: 1, events: [] }).success).toBe(false);
    expect(telemetryBody.safeParse({ v: 1, events: Array(11).fill(VITAL) }).success).toBe(false);
    expect(telemetryBody.safeParse({ v: 1, events: [{ ...VITAL, name: 'FID' }] }).success).toBe(false);
    expect(telemetryBody.safeParse({ v: 1, events: [{ ...VITAL, value: -1 }] }).success).toBe(false);
    expect(telemetryBody.safeParse({ v: 1, events: [{ ...ERR, message: 'x'.repeat(501) }] }).success).toBe(false);
    expect(telemetryBody.safeParse({ v: 2, events: [VITAL] }).success).toBe(false);
  });
  it('ambang web.dev', () => {
    expect(vitalRating('LCP', 2500)).toBe('good');
    expect(vitalRating('LCP', 3000)).toBe('needs-improvement');
    expect(vitalRating('LCP', 4001)).toBe('poor');
    expect(vitalRating('CLS', 0.3)).toBe('poor');
    expect(vitalRating('INP', 150)).toBe('good');
  });
});

describe('POST /v1/platform/telemetry', () => {
  let cap: { server: Server; got: string[] } | null = null;
  beforeEach(() => settings.apply({ 'observability.web_rum_enabled': false, 'observability.web_errors_enabled': false }));
  afterEach(() => {
    resetCustomMetrics();
    initErrorReporting('test', '');
    cap?.server.close();
    cap = null;
  });

  it('saklar mati (bawaan): 204 dan TIDAK memproses apa pun — bahkan payload tak valid tidak ditolak/dihitung', async () => {
    const app = await build();
    expect((await post(app, [VITAL, ERR])).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/v1/platform/telemetry', headers: { 'content-type': 'application/json' }, payload: { bukan: 'skema' } })).statusCode).toBe(204);
    const m = await metrics(app);
    expect(m).not.toContain('rave_web_');
    await app.close();
  });

  it('RUM aktif: vital & playback masuk metrik; error TIDAK (saklar error mati)', async () => {
    settings.apply({ 'observability.web_rum_enabled': true });
    const app = await build();
    const r = await post(app, [VITAL, { t: 'vital', name: 'CLS', value: 0.02, route: '/app' }, { t: 'playback', outcome: 'ok', ms: 640 }, { t: 'playback', outcome: 'fail', reason: 'server' }, ERR]);
    expect(r.statusCode).toBe(204);
    const m = await metrics(app);
    expect(m).toContain('rave_web_vitals_total{service="platform",metric="LCP",rating="needs-improvement",route="/app/artist/:idOrSlug"} 1');
    expect(m).toContain('rave_web_vitals_total{service="platform",metric="CLS",rating="good",route="/app"} 1');
    expect(m).toContain('rave_web_lcp_ms_count{service="platform"} 1');
    expect(m).toContain('rave_web_playback_start_total{service="platform",outcome="ok",reason="none"} 1');
    expect(m).toContain('rave_web_playback_start_total{service="platform",outcome="fail",reason="server"} 1');
    expect(m).toContain('rave_web_playback_start_ms_count{service="platform"} 1');
    expect(m).not.toContain('rave_web_errors_total');
    await app.close();
  });

  it('label rute dinormalisasi di server walau klien mengirim URL mentah (cegah kardinalitas/token di label)', async () => {
    settings.apply({ 'observability.web_rum_enabled': true });
    const app = await build();
    await post(app, [{ ...VITAL, route: 'https://x.test/s/t/Ab3dEf6hIj9lMn2pQr5tUv8x?token=SECRET' }]);
    const m = await metrics(app);
    expect(m).not.toMatch(/SECRET|Ab3dEf6hIj9lMn2pQr5tUv8x|x\.test/);
    expect(m).toContain('route="other"');
    await app.close();
  });

  it('M1: 400 rute acak dari klien tidak menambah deret; rute sah tetap tercatat', async () => {
    settings.apply({ 'observability.web_rum_enabled': true });
    const app = await build();
    for (let i = 0; i < 40; i++) await post(app, Array.from({ length: 10 }, (_, j) => ({ ...VITAL, route: `/acak-${i}-${j}/x` })));
    await post(app, [{ ...VITAL, route: '/' }, { ...VITAL, route: '/app/artist/:idOrSlug' }]);
    const m = await metrics(app);
    const series = m.match(/^rave_web_vitals_total\{/gm) ?? [];
    expect(series.length).toBeLessThanOrEqual(3); // other, /, /app/artist/:idOrSlug
    expect(m).toContain('metric="LCP",rating="needs-improvement",route="other"} 400');
    expect(m).toMatch(/route="\/"\} 1/);
    expect(m).toContain('route="/app/artist/:idOrSlug"');
    expect(m).not.toContain('acak');
    await app.close();
  });

  it('error aktif: dihitung & diteruskan ke vendor ter-scrub bila DSN diset; tanpa DSN tidak ada request keluar', async () => {
    settings.apply({ 'observability.web_errors_enabled': true });
    const got: string[] = [];
    const server = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => (got.push(b), res.end('{}')));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cap = { server, got };
    const app = await build();
    await post(app, [{ ...ERR, message: 'gagal milik budi@contoh.id' }]);
    await flushErrorReports(500);
    expect(got).toHaveLength(0); // tanpa SENTRY_DSN
    expect(await metrics(app)).toContain('rave_web_errors_total{service="platform",source="onerror"} 1');

    initErrorReporting('platform', `http://k@127.0.0.1:${(server.address() as AddressInfo).port}/3`);
    await post(app, [{ ...ERR, message: 'gagal milik budi@contoh.id lain' }]);
    await flushErrorReports(2000);
    expect(got).toHaveLength(1);
    expect(got[0]).not.toContain('budi@contoh.id');
    await app.close();
  });

  it('saklar hidup + payload tak valid → 400 (bukan 5xx)', async () => {
    settings.apply({ 'observability.web_rum_enabled': true });
    const app = await build();
    expect((await post(app, [{ t: 'vital', name: 'LCP', value: 'abc', route: '/' }])).statusCode).toBe(400);
    await app.close();
  });

  it('ingest(): flag per jenis dihormati', () => {
    expect(ingest([VITAL as any, ERR as any], { rum: false, errors: false })).toBe(0);
    expect(ingest([VITAL as any, ERR as any], { rum: true, errors: false })).toBe(1);
  });
});
