import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureLocale, useLocale } from '@/lib/i18n';
import type { S3Usage } from '@/lib/types';
import { S3Capacity } from './StorageCapacity';

beforeAll(async () => {
  await ensureLocale('id', ['common', 'admin']);
  useLocale.setState({ locale: 'id' });
  Object.assign(useLocale.getInitialState(), useLocale.getState());
});

const base: S3Usage = {
  bucket: 'rave-media', endpoint_host: 's3.x', services: ['catalog'], used_bytes: 3 * 1024 ** 3, objects: 1200,
  by_prefix: [{ prefix: 'uploads/', bytes: 3 * 1024 ** 3, objects: 1200 }, { prefix: 'other', bytes: 0, objects: 0 }],
  quota_bytes: 10 * 1024 ** 3, used_pct: 30, warn_pct: 80, over_warn: false,
  measured_at: '2026-12-21T14:00:00.000Z', last_ok_at: '2026-12-21T14:00:00.000Z', duration_ms: 842, partial: false, status: 'ok',
};
function render(u: S3Usage, measuring = false) {
  const qc = new QueryClient();
  qc.setQueryData(['platform-storage'], { s3: [u], s3_measuring: measuring });
  return renderToStaticMarkup(<QueryClientProvider client={qc}><MemoryRouter><S3Capacity /></MemoryRouter></QueryClientProvider>);
}

describe('S3Capacity (markup)', () => {
  it('ok: pemakaian, meter, rincian prefiks', () => {
    const o = render(base);
    expect(o).toContain('3 GB');
    expect(o).toContain('role="meter"');
    expect(o).toContain('uploads/');
    expect(o).not.toContain('Kuota tidak diketahui');
  });
  it('kuota null: petunjuk storage.s3_quota_gb, tanpa meter', () => {
    const o = render({ ...base, quota_bytes: null, used_pct: null });
    expect(o).toContain('Kuota tidak diketahui');
    expect(o).toContain('storage.s3_quota_gb');
    expect(o).not.toContain('role="meter"');
  });
  it('over_warn + partial', () => {
    const o = render({ ...base, used_pct: 91, over_warn: true, partial: true });
    expect(o).toContain('Melewati 80% kuota');
    expect(o).toContain('Batas bawah');
    expect(o).toContain('≥ ');
  });
  it('list_denied: petunjuk ListBucket + angka lama', () => {
    const o = render({ ...base, status: 'list_denied', error: 'x' });
    expect(o).toContain('Izin List belum diberikan');
    expect(o).toContain('ListBucket');
    expect(o).toContain('hitung sukses terakhir');
  });
  it('never: tanpa angka', () => {
    const o = render({ ...base, status: 'never', last_ok_at: null, measured_at: null, used_bytes: 0, objects: 0, by_prefix: [] });
    expect(o).toContain('Belum pernah dihitung');
    expect(o).not.toContain('role="meter"');
  });
  it('s3_measuring menonaktifkan tombol', () => {
    expect(render(base, true)).toMatch(/<button[^>]*disabled[^>]*>.*Sedang menghitung/s);
  });
});
