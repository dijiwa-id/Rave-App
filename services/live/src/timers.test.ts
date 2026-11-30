import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { settings } from '@rave/service-kit';
import { SETTINGS_BY_KEY } from '@rave/domain/settings';

process.env.LIVE_DIR ??= mkdtempSync(join(tmpdir(), 'rave-live-test-'));

let mgr: typeof import('./manager.js');
beforeAll(async () => {
  mgr = await import('./manager.js');
}, 60_000);

describe('timer live dari pengaturan platform', () => {
  afterEach(() => settings.apply({ 'live.watchdog_interval_seconds': 3, 'live.viewers_flush_seconds': 5 }));

  it('terdaftar dengan default = nilai lama (3 dtk / 5 dtk) dan batas min/max', () => {
    expect(SETTINGS_BY_KEY['live.watchdog_interval_seconds']).toMatchObject({ type: 'number', default: 3, min: 1, max: 30, consumers: ['live'] });
    expect(SETTINGS_BY_KEY['live.viewers_flush_seconds']).toMatchObject({ type: 'number', default: 5, min: 2, max: 60, consumers: ['live'] });
    expect(mgr.watchdogMs()).toBe(3000);
    expect(mgr.viewersFlushMs()).toBe(5000);
  });

  it('nilai baru terbaca langsung (job membaca ulang tiap putaran, tanpa restart)', () => {
    settings.apply({ 'live.watchdog_interval_seconds': 10, 'live.viewers_flush_seconds': 15 });
    expect(mgr.watchdogMs()).toBe(10_000);
    expect(mgr.viewersFlushMs()).toBe(15_000);
  });

  it('nilai di luar batas / rusak dijepit (tidak pernah loop rapat atau mati)', () => {
    settings.apply({ 'live.watchdog_interval_seconds': 0, 'live.viewers_flush_seconds': 9999 });
    expect(mgr.watchdogMs()).toBe(1000);
    expect(mgr.viewersFlushMs()).toBe(60_000);
    settings.apply({ 'live.watchdog_interval_seconds': 'abc', 'live.viewers_flush_seconds': null });
    expect(mgr.watchdogMs()).toBe(3000);
    expect(mgr.viewersFlushMs()).toBe(2000); // Number(null) = 0 → batas bawah
  });

  it('heartbeat instance tetap (terikat jendela hidup bersama replika)', () => {
    expect(mgr.HEARTBEAT_MS).toBe(5000);
    expect(mgr.ALIVE_SECONDS * 1000).toBeGreaterThanOrEqual(mgr.HEARTBEAT_MS * 3);
  });
});
