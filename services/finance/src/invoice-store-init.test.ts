import { afterEach, describe, expect, it, vi } from 'vitest';
import { initInvoiceStorage, invoiceStorageStatus, invoiceStore, setInvoiceStoreForTest } from './invoice-store.js';

afterEach(() => {
  setInvoiceStoreForTest(null);
  vi.unstubAllEnvs();
});

describe('finance: backend invoice dipilih saat start (dasbor > env, fallback env)', () => {
  it('platform tak terjangkau → env (local) + penanda fallback, tidak melempar', async () => {
    vi.stubEnv('INTERNAL_SERVICE_SECRET', 'x'.repeat(32));
    vi.stubEnv('SERVICE_URL_PLATFORM', 'http://127.0.0.1:9');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await initInvoiceStorage({ attempts: 1, delaysMs: [0] });
    expect(invoiceStorageStatus()).toMatchObject({ service: 'finance', driver: 'local', source: 'env', fallback_reason: 'platform_unreachable' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('platform tidak terjangkau'));
    expect(invoiceStore()).toBeTruthy();
    warn.mockRestore();
  });
  it('env s3 + platform tak terjangkau → tetap s3 dari env', async () => {
    vi.stubEnv('STORAGE_DRIVER', 's3');
    vi.stubEnv('S3_ENDPOINT', 'http://127.0.0.1:9');
    vi.stubEnv('S3_BUCKET', 'b');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'a');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 's');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await initInvoiceStorage({ attempts: 1, delaysMs: [0] });
    expect(invoiceStorageStatus()).toMatchObject({ driver: 's3', source: 'env', bucket: 'b', endpoint_host: '127.0.0.1:9' });
    warn.mockRestore();
  });
});
