import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.fn();
vi.mock('@/lib/api', () => ({
  api: (...a: unknown[]) => apiMock(...a),
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      public problem: object,
    ) {
      super('x');
    }
  },
  forceRefresh: vi.fn(),
}));
vi.mock('@/stores/auth', () => ({ useAuth: { getState: () => ({ accessToken: 'tok', refreshToken: null }) } }));
vi.mock('@/lib/i18n', () => ({ currentLocale: () => 'id' }));
vi.mock('@/components/ui', () => ({ toast: { info: vi.fn() } }));

import { uploadWithProgress } from './upload';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
}
let calls: Call[] = [];
let hang = false;
let behaviour: (c: Call) => { status: number; body?: unknown } | 'error' = () => ({ status: 200, body: {} });

class FakeXHR {
  upload: { onprogress?: (e: unknown) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  status = 0;
  statusText = '';
  responseText = '';
  private c: Call = { method: '', url: '', headers: {} };
  open(m: string, u: string) {
    this.c.method = m;
    this.c.url = u;
  }
  setRequestHeader(k: string, v: string) {
    this.c.headers[k.toLowerCase()] = v;
  }
  abort() {
    this.onabort?.();
  }
  send(f: File) {
    calls.push(this.c);
    if (hang) return;
    queueMicrotask(() => {
      const r = behaviour(this.c);
      if (r === 'error') return this.onerror?.();
      this.upload.onprogress?.({ loaded: f.size, total: f.size, lengthComputable: true });
      this.status = r.status;
      this.responseText = r.body ? JSON.stringify(r.body) : '';
      this.onload?.();
    });
  }
}

const file = new File([new Uint8Array(10)], 'a.wav', { type: 'audio/wav' });
const reg = (direct = true) => ({
  upload_id: 'u1',
  upload_url: '/v1/studio/uploads/u1',
  public_url: '/v1/catalog/media/u1.wav',
  ...(direct ? { direct: { method: 'PUT', url: 'https://bucket.example/incoming/u1.wav?sig=1', headers: { 'content-type': 'audio/wav', 'content-length': '10' }, complete_url: '/v1/studio/uploads/u1/complete' } } : {}),
});

beforeEach(() => {
  calls = [];
  hang = false;
  apiMock.mockReset();
  behaviour = () => ({ status: 200, body: {} });
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
});

describe('uploadWithProgress', () => {
  it('direct: PUT ke bucket tanpa token, lalu complete; upload_url tidak dipakai', async () => {
    apiMock.mockResolvedValueOnce(reg()).mockResolvedValueOnce({ public_url: '/m/u1.wav', meta: { duration_ms: 5 }, warnings: ['w'], transcode_status: 'pending' });
    const onProgress = vi.fn();
    const r = await uploadWithProgress(file, 'audio', { onProgress });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('bucket.example');
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.headers['content-length']).toBeUndefined();
    expect(calls[0]!.headers['content-type']).toBe('audio/wav');
    expect(apiMock.mock.calls[1]![0]).toBe('/v1/studio/uploads/u1/complete');
    expect(onProgress).toHaveBeenCalled();
    expect(r).toMatchObject({ upload_id: 'u1', url: '/m/u1.wav', transcode_status: 'pending', warnings: ['w'] });
  });

  it('tanpa direct: PUT lewat API dengan token', async () => {
    apiMock.mockResolvedValueOnce(reg(false));
    behaviour = () => ({ status: 200, body: { public_url: '/m/x.wav', meta: {} } });
    const r = await uploadWithProgress(file, 'audio');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/v1/studio/uploads/u1');
    expect(calls[0]!.headers.authorization).toBe('Bearer tok');
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(r.url).toBe('/m/x.wav');
  });

  it('direct gagal (CORS/jaringan) → fallback ke upload_url, tanpa complete', async () => {
    apiMock.mockResolvedValueOnce(reg());
    behaviour = (c) => (c.url.includes('bucket.example') ? 'error' : { status: 200, body: { public_url: '/m/y.wav', meta: {} } });
    const r = await uploadWithProgress(file, 'audio');
    expect(calls.map((c) => c.url)).toEqual(['https://bucket.example/incoming/u1.wav?sig=1', '/v1/studio/uploads/u1']);
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(r.url).toBe('/m/y.wav');
  });

  it('direct 403 dari bucket → fallback', async () => {
    apiMock.mockResolvedValueOnce(reg());
    behaviour = (c) => (c.url.includes('bucket.example') ? { status: 403 } : { status: 200, body: { meta: {} } });
    await uploadWithProgress(file, 'audio');
    expect(calls).toHaveLength(2);
  });

  it('complete ditolak validasi → dilempar, tidak unggah ulang', async () => {
    const { ApiError } = await import('@/lib/api');
    apiMock.mockResolvedValueOnce(reg()).mockRejectedValueOnce(new ApiError(422, { detail: 'bukan audio' }));
    await expect(uploadWithProgress(file, 'audio')).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(1);
  });

  it('complete: galat jaringan diulang sekali', async () => {
    apiMock.mockResolvedValueOnce(reg()).mockRejectedValueOnce(new TypeError('fetch')).mockResolvedValueOnce({ meta: {} });
    await uploadWithProgress(file, 'audio');
    expect(apiMock).toHaveBeenCalledTimes(3);
    expect(calls).toHaveLength(1);
  });

  it('dibatalkan pengguna saat PUT direct → AbortError, TIDAK fallback, tidak complete', async () => {
    apiMock.mockResolvedValueOnce(reg());
    hang = true;
    const ac = new AbortController();
    const p = uploadWithProgress(file, 'audio', { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(1);
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('dibatalkan saat complete → dilempar apa adanya, tidak diulang', async () => {
    apiMock.mockResolvedValueOnce(reg()).mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(uploadWithProgress(file, 'audio')).rejects.toMatchObject({ name: 'AbortError' });
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });

  it('complete: dua galat jaringan berturut-turut → dilempar (tak ada unggah ulang)', async () => {
    apiMock.mockResolvedValueOnce(reg()).mockRejectedValue(new TypeError('fetch'));
    await expect(uploadWithProgress(file, 'audio')).rejects.toBeInstanceOf(TypeError);
    expect(apiMock).toHaveBeenCalledTimes(3);
    expect(calls).toHaveLength(1);
  });

  it('dua berkas bersamaan: masing-masing memakai target & complete_url sendiri', async () => {
    const mk = (id: string) => ({ ...reg(), upload_id: id, direct: { ...reg().direct!, url: `https://bucket.example/incoming/${id}.wav?sig=1`, complete_url: `/v1/studio/uploads/${id}/complete` } });
    apiMock.mockImplementation(async (path: string) => {
      if (path === '/v1/studio/uploads') return mk(`u${apiMock.mock.calls.filter((c) => c[0] === path).length}`);
      return { public_url: `/m/${path}`, meta: {} };
    });
    const [a, b] = await Promise.all([uploadWithProgress(file, 'audio'), uploadWithProgress(file, 'audio')]);
    expect(new Set(calls.map((c) => c.url)).size).toBe(2);
    expect(a.url).not.toBe(b.url);
    expect(calls.every((c) => c.headers.authorization === undefined)).toBe(true);
  });

  it('berkas besar (2 GB) tidak dibaca ke memori: File diteruskan apa adanya ke xhr.send', async () => {
    const big = new File([new Uint8Array(1)], 'big.wav', { type: 'audio/wav' });
    Object.defineProperty(big, 'size', { value: 2 * 1024 ** 3 });
    apiMock.mockResolvedValueOnce(reg()).mockResolvedValueOnce({ meta: {} });
    await uploadWithProgress(big, 'audio');
    expect(apiMock.mock.calls[0]![1].body.size).toBe(2 * 1024 ** 3);
  });
});
