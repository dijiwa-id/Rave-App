// Riwayat pengaturan: filter additive `keys=` (T1 #117) — divalidasi terhadap katalog, dibatasi jumlahnya, hanya Super Admin.
import { describe, expect, it } from 'vitest';
import { SETTINGS } from '@rave/domain/settings';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { HISTORY_KEYS_MAX, parseHistoryKeys, settingsRoutes } from './settings.js';

describe('parseHistoryKeys', () => {
  it('tanpa filter → null (semua)', () => {
    expect(parseHistoryKeys()).toBeNull();
    expect(parseHistoryKeys('', '')).toBeNull();
  });
  it('key lama tetap diterima apa adanya', () => {
    expect(parseHistoryKeys('kunci.usang')).toEqual(['kunci.usang']);
  });
  it('keys: dipisah koma, dirapikan, tanpa duplikat, digabung dengan key', () => {
    const [a, b] = SETTINGS;
    expect(parseHistoryKeys(undefined, ` ${a!.key} , ${b!.key},${a!.key},`)).toEqual([a!.key, b!.key]);
    expect(parseHistoryKeys(b!.key, a!.key)).toEqual([b!.key, a!.key]);
  });
  it('kunci tak dikenal → 400', () => {
    expect(() => parseHistoryKeys(undefined, `${SETTINGS[0]!.key},nope.nope`)).toThrow(/tidak dikenal/);
  });
  it('parameter diulang (array) → 400, bukan 500', () => {
    expect(() => parseHistoryKeys(undefined, [SETTINGS[0]!.key, SETTINGS[1]!.key])).toThrow(/dipisah koma/);
    expect(() => parseHistoryKeys(['a', 'b'])).toThrow(/satu nilai/);
  });
  it('melebihi batas → 400', () => {
    const many = Array.from({ length: HISTORY_KEYS_MAX + 1 }, (_, i) => `k${i}`).join(',');
    expect(() => parseHistoryKeys(undefined, many)).toThrow(/Maksimal/);
  });
});

describe('GET /v1/admin/platform/settings/history', () => {
  const k = SETTINGS[0]!.key;
  async function setup() {
    const calls: unknown[][] = [];
    const f = fakeDb((sql, p) => {
      if (sql.startsWith('SELECT key, value, updated_by')) return [];
      if (sql.startsWith('SELECT version FROM settings_state')) return [{ version: 1 }];
      if (sql.includes('FROM settings_history')) {
        calls.push(p);
        return [{ id: '1', key: k }];
      }
      return undefined;
    });
    const app = await testApp((a) => settingsRoutes(a, { db: f.db } as any));
    return { app, calls, sa: await authAs({ sub: '0190a000-0000-7000-8000-000000000001', roles: ['superadmin'] }) };
  }
  it('keys= diteruskan sebagai array ke SQL', async () => {
    const { app, calls, sa } = await setup();
    const r = await app.inject({ method: 'GET', url: `/v1/admin/platform/settings/history?keys=${k}`, headers: sa });
    expect(r.statusCode).toBe(200);
    expect(calls[0]![0]).toEqual([k]);
  });
  it('tanpa filter → parameter null; kunci tak dikenal → 400; non Super Admin → 403', async () => {
    const { app, calls, sa } = await setup();
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/settings/history', headers: sa })).statusCode).toBe(200);
    expect(calls[0]![0]).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/settings/history?keys=zzz', headers: sa })).statusCode).toBe(400);
    const fan = await authAs({ sub: '0190a000-0000-7000-8000-000000000002' });
    expect((await app.inject({ method: 'GET', url: `/v1/admin/platform/settings/history?keys=${k}`, headers: fan })).statusCode).toBe(403);
  });
});
