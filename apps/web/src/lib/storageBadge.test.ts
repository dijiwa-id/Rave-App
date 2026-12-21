import { describe, expect, it } from 'vitest';
import { storageBadge, storageOwner, type StorageIntegration } from './storageBadge';

const s3 = { driver: 's3' as const, bucket: 'rave', endpoint_host: 'r2.example.com' };
const mk = (o: Partial<StorageIntegration> = {}): StorageIntegration => ({ active: { catalog: s3, finance: s3 }, pending_restart: false, last_test: { ok: true }, ...o });

describe('storageBadge', () => {
  it('pemetaan folder → layanan', () => {
    expect(storageOwner('uploads')).toBe('catalog');
    expect(storageOwner('invoices')).toBe('finance');
    expect(storageOwner('backups')).toBeNull();
    expect(storageOwner('branding')).toBeNull();
  });
  it('s3 aktif + sehat → s3_ok dengan bucket & host', () => {
    expect(storageBadge('uploads', mk())).toEqual({ kind: 's3_ok', bucket: 'rave', endpoint_host: 'r2.example.com' });
    expect(storageBadge('invoices', mk()).kind).toBe('s3_ok');
  });
  it('menunggu restart / perlu diuji', () => {
    expect(storageBadge('uploads', mk({ pending_restart: true })).kind).toBe('s3_restart');
    expect(storageBadge('uploads', mk({ last_test: { ok: false } })).kind).toBe('s3_untested');
    expect(storageBadge('uploads', mk({ last_test: null })).kind).toBe('s3_untested');
  });
  it('fallback ke env, disk lokal, tak dapat dipastikan', () => {
    expect(storageBadge('uploads', mk({ active: { catalog: { ...s3, fallback_reason: 'platform tidak terjangkau' } } })).kind).toBe('fallback');
    expect(storageBadge('uploads', mk({ active: { catalog: { driver: 'local' } } })).kind).toBe('local');
    expect(storageBadge('uploads', mk({ active: { catalog: null } })).kind).toBe('unknown');
    expect(storageBadge('uploads', mk({ pending_restart: null })).kind).toBe('unknown');
    expect(storageBadge('uploads', undefined).kind).toBe('unknown');
  });
  it('folder selalu lokal tidak bergantung pada data', () => {
    expect(storageBadge('backups', mk()).kind).toBe('local_fixed');
    expect(storageBadge('branding', undefined).kind).toBe('local_fixed');
    // Kontrak PDF booking selalu di disk lokal (tidak ikut S3), bahkan saat driver catalog/finance = s3.
    expect(storageBadge('contracts', mk()).kind).toBe('local_fixed');
    expect(storageBadge('contracts', undefined).kind).toBe('local_fixed');
    expect(storageOwner('contracts')).toBeNull();
  });
});
