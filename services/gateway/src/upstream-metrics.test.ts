import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { flushErrorReports, initErrorReporting, installObservability, resetCustomMetrics } from '@rave/service-kit';
import { afterEach, describe, expect, it } from 'vitest';
import { installUpstreamMetrics, reportUpstreamFailure, upstreamLookup } from './upstream-metrics.js';

describe('upstreamLookup', () => {
  const look = upstreamLookup([
    ['/v1/ticketing', 'ticketing'],
    ['/v1/premium/trial', 'iam'],
  ]);
  it('memetakan pola rute proxy → nama service', () => {
    expect(look('/v1/ticketing/*')).toBe('ticketing');
    expect(look('/v1/premium/trial/*')).toBe('iam');
    expect(look('/healthz')).toBeUndefined();
    expect(look(undefined)).toBeUndefined();
  });
});

describe('metrik & pelapor galat upstream', () => {
  afterEach(() => {
    resetCustomMetrics();
    initErrorReporting('test', '');
  });

  it('5xx per upstream dihitung dengan label pola (bukan URL); 2xx/4xx tidak', async () => {
    const app = Fastify({ logger: false });
    installObservability(app, { service: 'gateway', metricsEnabled: true });
    installUpstreamMetrics(app, upstreamLookup([['/v1/ticketing', 'ticketing']]));
    app.get('/v1/ticketing/*', async (req, reply) => {
      const p = (req.params as any)['*'];
      return p.startsWith('bad') ? reply.status(502).send({}) : p.startsWith('nf') ? reply.status(404).send({}) : { ok: 1 };
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/v1/ticketing/bad/tok-RAHASIA-123' });
    await app.inject({ method: 'GET', url: '/v1/ticketing/bad2' });
    await app.inject({ method: 'GET', url: '/v1/ticketing/ok' });
    await app.inject({ method: 'GET', url: '/v1/ticketing/nf' });
    const m = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(m).toContain('rave_gateway_upstream_5xx_total{service="gateway",upstream="ticketing",route="/v1/ticketing/*",status="502"} 2');
    expect(m).toContain('rave_gateway_upstream_5xx_duration_seconds_count{service="gateway",upstream="ticketing",status="502"} 2');
    expect(m).not.toContain('RAHASIA');
    expect(m).not.toMatch(/status="(200|404)"\} \d+\n.*upstream_5xx/);
    await app.close();
  });

  it('503/504 dilaporkan dengan nama service, pola rute, status, durasi, request_id; tanpa path/query mentah', async () => {
    const got: string[] = [];
    const server = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => (got.push(b), res.end('{}')));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    initErrorReporting('gateway', `http://k@127.0.0.1:${(server.address() as AddressInfo).port}/1`);
    const app = Fastify({ logger: false, genReqId: () => 'rid-42' });
    app.get('/v1/ticketing/*', async (req, reply) => {
      reportUpstreamFailure(reply, Object.assign(new Error('connect ECONNREFUSED ticketing:4008'), { code: 'ECONNREFUSED' }), 'ticketing', 503, 'ECONNREFUSED');
      return reply.status(503).send({});
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/v1/ticketing/orders/xyz?token=SECRETQ', headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh' } });
    await flushErrorReports(2000);
    server.close();
    expect(got).toHaveLength(1);
    const raw = got[0]!;
    expect(raw).not.toMatch(/SECRETQ|eyJhbGci|orders\/xyz/);
    const ev = JSON.parse(raw.split('\n')[2]!);
    expect(ev.tags).toMatchObject({ service: 'gateway', request_id: 'rid-42', status: 503 });
    expect(ev.extra).toMatchObject({ kind: 'upstream_unavailable', upstream: 'ticketing', route: '/v1/ticketing/*', status: 503, errno: 'ECONNREFUSED' });
    expect(typeof ev.extra.duration_ms).toBe('number');
    expect(ev.request.url).toBe('/v1/ticketing/*');
    await app.close();
  });
});
