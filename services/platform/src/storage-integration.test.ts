import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@rave/service-kit';
import { buildStorageMeta, checklistFor, desiredDriver, runStorageTest, transitionBetween, transitionOf, type ServiceStorageStatus } from './storage-integration.js';

const cfg = (provider: string, over: Partial<IntegrationConfig> = {}): IntegrationConfig => ({ kind: 'storage', provider, config: { S3_BUCKET: 'b1', S3_ENDPOINT: 'https://s3.example.id' }, secrets: {}, updated_at: '2026-12-21T10:00:00.000Z', ...over });
const st = (over: Partial<ServiceStorageStatus> = {}): ServiceStorageStatus => ({ service: 'catalog', driver: 'local', source: 'env', started_at: '2026-12-21T09:00:00.000Z', ...over });

describe('transisi driver & checklist', () => {
  it('local→s3 memuat storage:migrate; s3→local memuat hydrate + eviction; sama = kosong', () => {
    expect(checklistFor('local_to_s3').map((c) => c.id)).toEqual(expect.arrayContaining(['migrate', 'restart']));
    expect(checklistFor('local_to_s3').find((c) => c.id === 'migrate')!.text).toContain('storage:migrate');
    expect(checklistFor('s3_to_local').find((c) => c.id === 'hydrate')!.text).toContain('storage:hydrate');
    expect(checklistFor('s3_to_local').map((c) => c.id)).toContain('eviction');
    expect(checklistFor(null)).toEqual([]);
    expect(checklistFor('s3_changed').map((c) => c.id)).toContain('old-bucket');
  });
  it('transitionOf / transitionBetween (env sebagai awal bila dasbor kosong)', () => {
    expect(transitionOf('local', 's3')).toBe('local_to_s3');
    expect(transitionOf('s3', 'local')).toBe('s3_to_local');
    expect(transitionOf('s3', 's3', true)).toBeNull();
    expect(transitionOf('s3', 's3', false)).toBe('s3_changed');
    expect(transitionBetween(null, cfg('s3'), {})).toBe('local_to_s3');
    expect(transitionBetween(cfg('s3'), cfg('local'), {})).toBe('s3_to_local');
    expect(transitionBetween(null, cfg('local'), { STORAGE_DRIVER: 's3' })).toBe('s3_to_local');
    expect(transitionBetween(cfg('s3'), cfg('s3'), {})).toBeNull();
    expect(transitionBetween(cfg('s3'), cfg('s3', { config: { S3_BUCKET: 'b2', S3_ENDPOINT: 'https://s3.example.id' } }), {})).toBe('s3_changed');
  });
  it('desiredDriver', () => {
    expect(desiredDriver(null, {})).toBe('local');
    expect(desiredDriver(null, { STORAGE_DRIVER: 'S3' })).toBe('s3');
    expect(desiredDriver(cfg('local'), { STORAGE_DRIVER: 's3' })).toBe('local');
  });
});

describe('buildStorageMeta: tersimpan tapi belum aktif', () => {
  it('dasbor s3 lebih baru dari start & driver aktif local → pending + checklist local→s3', () => {
    const m = buildStorageMeta(cfg('s3'), { catalog: st(), finance: st({ service: 'finance' }) });
    expect(m).toMatchObject({ applies: 'after_restart', configured_driver: 's3', pending_restart: true, transition: 'local_to_s3' });
    expect(m.checklist.length).toBeGreaterThan(0);
  });
  it('transisi eksplisit null (PUT diulang) tetap dihitung dari driver aktif catalog selama pending', () => {
    const m = buildStorageMeta(cfg('s3'), { catalog: st(), finance: st({ service: 'finance' }) }, null);
    expect(m).toMatchObject({ pending_restart: true, transition: 'local_to_s3' });
    expect(m.checklist.map((c) => c.id)).toContain('migrate');
    // eksplisit non-null menang
    expect(buildStorageMeta(cfg('s3'), { catalog: st(), finance: null }, 's3_to_local').transition).toBe('s3_to_local');
  });
  it('service sudah start setelah disimpan dengan driver sama → tidak pending', () => {
    const s = st({ driver: 's3', source: 'dashboard', started_at: '2026-12-21T11:00:00.000Z' });
    const m = buildStorageMeta(cfg('s3'), { catalog: s, finance: { ...s, service: 'finance' } });
    expect(m.pending_restart).toBe(false);
    expect(m.transition).toBeNull();
  });
  it('salah satu service tak terjangkau → null (tidak pasti); satu pending → true', () => {
    const s = st({ driver: 's3', source: 'dashboard', started_at: '2026-12-21T11:00:00.000Z' });
    expect(buildStorageMeta(cfg('s3'), { catalog: s, finance: null }).pending_restart).toBeNull();
    expect(buildStorageMeta(cfg('s3'), { catalog: s, finance: st({ service: 'finance' }) }).pending_restart).toBe(true);
  });
  it('dasbor dihapus tetapi proses masih memakai dasbor → pending', () => {
    const s = st({ driver: 's3', source: 'dashboard' });
    expect(buildStorageMeta(null, { catalog: s, finance: { ...s, service: 'finance' } }).pending_restart).toBe(true);
  });
});

describe('runStorageTest', () => {
  it('provider local → tidak ada bucket', async () => {
    const r = await runStorageTest(cfg('local'));
    expect(r.ok).toBe(false);
    expect(r.message_en).toMatch(/no bucket/);
  });
  it('konfigurasi tak lengkap → pesan generik tanpa melempar', async () => {
    const r = await runStorageTest(cfg('s3'));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/tidak lengkap/);
  });
});
