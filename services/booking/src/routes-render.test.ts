// #116 tahap 2: /internal/pdf/render — galat renderer tidak bocor ke pemanggil; hanya svc:finance.
import { describe, expect, it, vi } from 'vitest';
import { serviceHeaders } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';

const render = vi.fn();
vi.mock('./contract-pdf.js', () => ({ renderDocumentPdf: (...a: unknown[]) => render(...a) }));
import { renderRoutes } from './routes-render.js';

const post = async (headers: Record<string, string>) => {
  const app = await testApp((a) => renderRoutes(a));
  return app.inject({ method: 'POST', url: '/internal/pdf/render', headers, payload: { html: '<p>x</p>' } });
};

describe('/internal/pdf/render', () => {
  it('sukses → application/pdf no-store', async () => {
    render.mockResolvedValueOnce({ pdf: Buffer.from('%PDF-1.7'), blocked: [] });
    const r = await post(await serviceHeaders('finance'));
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['cache-control']).toBe('no-store');
  });
  it('Chromium gagal → 503 generik tanpa path/pesan internal', async () => {
    render.mockRejectedValueOnce(new Error('Failed to launch /usr/bin/chromium: secret-path'));
    const r = await post(await serviceHeaders('finance'));
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toMatch(/chromium|secret-path/i);
  });
  it('hasil melebihi batas ukuran → 503', async () => {
    render.mockResolvedValueOnce({ pdf: Buffer.alloc(9 * 1024 * 1024), blocked: [] });
    expect((await post(await serviceHeaders('finance'))).statusCode).toBe(503);
  });
  it('timeout total → signal dibatalkan (page Chromium ditutup, slot dilepas) dan 503 generik', async () => {
    vi.useFakeTimers();
    let sig: AbortSignal | undefined;
    render.mockImplementationOnce((_h: string, o: { signal: AbortSignal }) => ((sig = o.signal), new Promise(() => {})));
    const p = post(await serviceHeaders('finance'));
    await vi.advanceTimersByTimeAsync(41_000);
    const r = await p;
    vi.useRealTimers();
    expect(sig?.aborted).toBe(true);
    expect(r.statusCode).toBe(503);
  });
  it('bukan svc:finance / bukan service → ditolak, renderer tidak dipanggil', async () => {
    render.mockClear();
    expect([401, 403]).toContain((await post(await authAs({ sub: 'svc:ticketing', roles: ['service'] }))).statusCode);
    expect((await post(await authAs({ sub: '0190b000-0000-7000-8000-0000000000a3' }))).statusCode).toBeGreaterThanOrEqual(401);
    expect(render).not.toHaveBeenCalled();
  });
});
