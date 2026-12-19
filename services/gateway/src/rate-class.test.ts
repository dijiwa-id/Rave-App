import { describe, expect, it } from 'vitest';
import { settingDefaults, SETTINGS_BY_KEY } from '@rave/domain';
import { rateClass, rateMax } from './rate-class.js';

describe('rateClass', () => {
  it('tix hanya untuk POST /v1/ticketing/orders', () => {
    expect(rateClass('/v1/ticketing/orders', 'POST')).toBe('tix');
    expect(rateClass('/v1/ticketing/orders/', 'POST')).toBe('tix');
  });
  it('GET status order & sub-path lain memakai bucket umum', () => {
    expect(rateClass('/v1/ticketing/orders/abc', 'GET')).toBe('');
    expect(rateClass('/v1/ticketing/orders', 'GET')).toBe('');
    expect(rateClass('/v1/ticketing/orders/abc/simulate-pay', 'POST')).toBe('');
    expect(rateClass('/v1/ticketing/orders/abc/refund', 'POST')).toBe('tix');
    expect(rateClass('/v1/ticketing/orders/abc/refund', 'GET')).toBe('');
    expect(rateClass('/v1/ticketing/events', 'POST')).toBe('');
  });
  it('gabung ruang tunggu (POST queue) = tix; polling GET queue = bucket umum', () => {
    expect(rateClass('/v1/ticketing/events/0190a000-0000-7000-8000-0000000f1001/queue', 'POST')).toBe('tix');
    expect(rateClass('/v1/ticketing/events/x/queue', 'GET')).toBe('');
    expect(rateClass('/v1/ticketing/events/x/queue/y', 'POST')).toBe('');
    expect(rateClass('/v1/admin/ticketing/events/x/waiting-room', 'PATCH')).toBe('');
  });
  it('kelas lain tidak berubah; query tidak ikut dinilai oleh pemanggil (path saja)', () => {
    expect(rateClass('/v1/auth/otp/request', 'POST')).toBe('otp');
    expect(rateClass('/v1/auth/token', 'POST')).toBe('otp');
    expect(rateClass('/v1/auth/oauth/google/start')).toBe('otp');
    expect(rateClass('/v1/live/hls/x/index.m3u8')).toBe('hls');
    expect(rateClass('/v1/live/studio/streams/s1/ingest/seg')).toBe('ingest');
    expect(rateClass('/v1/webhooks/saweria/tok', 'POST')).toBe('saweria');
    expect(rateClass('/v1/webhooks/whatsapp', 'POST')).toBe('wa');
    expect(rateClass('/v1/webhooks/whatsapp/x')).toBe('');
    expect(rateClass('/v1/catalog/home')).toBe('');
    expect(rateClass('/v1/catalog/x/ingest/')).toBe('');
    expect(rateClass('/v1/premium/orders/o1/invoice.pdf')).toBe('pdf');
    expect(rateClass('/v1/pro/orgs/g1/orders/o1/invoice.pdf')).toBe('pdf');
    expect(rateClass('/v1/admin/pro/orders/o1/invoice.pdf')).toBe('pdf');
    expect(rateClass('/v1/premium/orders')).toBe('');
  });
  it('telemetri web: hanya POST ke ingest', () => {
    expect(rateClass('/v1/platform/telemetry', 'POST')).toBe('telemetry');
    expect(rateClass('/v1/platform/telemetry', 'GET')).toBe('');
    expect(rateClass('/v1/platform/config', 'POST')).toBe('');
  });
});

describe('rateMax', () => {
  const d = settingDefaults() as Record<string, any>;
  const num = (k: string) => d[k];
  it('tix membaca setting (default 30) dan mengikuti perubahan', () => {
    expect(rateMax('tix', num)).toBe(30);
    expect(rateMax('tix', (k) => (k === 'security.rate_limit_ticket_orders_per_minute' ? 120 : d[k]))).toBe(120);
  });
  it('kelas lain', () => {
    expect(rateMax('', num)).toBe(600);
    expect(rateMax('otp', num)).toBe(10);
    expect(rateMax('hls', num)).toBe(6000);
    expect(rateMax('saweria', num)).toBe(120);
    expect(rateMax('pdf', num)).toBe(20);
    expect(rateMax('telemetry', num)).toBe(60);
    expect(rateMax('wa', num)).toBe(600);
  });
  it('registri: batas 5..600, default 30, konsumen gateway', () => {
    const s = SETTINGS_BY_KEY['security.rate_limit_ticket_orders_per_minute'] as any;
    expect([s.default, s.min, s.max, s.unit, s.consumers]).toEqual([30, 5, 600, 'req/mnt', ['gateway']]);
  });
});
