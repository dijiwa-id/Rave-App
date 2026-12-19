import { describe, expect, it } from 'vitest';
import { buildClientError, installClientErrors, scrubMessage, scrubStack, shouldIgnoreError, stripUrls } from './clientErrors';

describe('scrub di browser', () => {
  it('URL di pesan: origin/query/hash dan segmen setelah ke-2 dibuang', () => {
    const s = stripUrls('gagal https://rave.example/v1/ticketing/orders/uuid-1?token=SECRET#h dan http://a.b');
    expect(s).not.toMatch(/SECRET|rave\.example|uuid-1|token=/);
    expect(s).toContain('/v1/ticketing/…');
  });
  it('path relatif ber-query dan fragmen ikut dibuang', () => {
    expect(scrubMessage('Failed to fetch /v1/x?code=123456')).toBe('Failed to fetch /v1/x');
    expect(scrubMessage('gagal /a/b/c/d#tokenrahasia')).not.toContain('tokenrahasia');
  });
  it('pesan: email, telepon, JWT, Bearer, angka panjang', () => {
    const s = scrubMessage('x budi@contoh.id 081234567890 Bearer abcdefghijkl eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh 3201234567890123');
    for (const bad of ['budi@contoh.id', '081234567890', 'abcdefghijkl', 'eyJhbGci', '3201234567890123']) expect(s).not.toContain(bad);
  });
  it('stack: origin & query dibuang, path aset tetap', () => {
    const s = scrubStack('Error: x\n    at f (https://rave.example/assets/i-1.js?t=SECRET:10:20)\n    at g (https://rave.example/assets/i-1.js:3:4)')!;
    expect(s).not.toMatch(/SECRET|rave\.example/);
    expect(s).toContain('/assets/i-1.js:10:20');
  });
  it('buildClientError: rute dinormalisasi, tanpa objek berisi data lain', () => {
    const e = Object.assign(new TypeError('boom 081234567890'), { response: { body: 'rahasia' }, token: 'T' });
    const p = buildClientError('onerror', e, 'https://x/s/t/Ab3dEf6hIj9lMn2pQr5tUv8x?token=1', '0.5.0');
    expect(JSON.stringify(p)).not.toMatch(/rahasia|081234567890|Ab3dEf6hIj9lMn2pQr5tUv8x|token=1/);
    expect(p).toMatchObject({ t: 'error', source: 'onerror', type: 'TypeError', route: '/s/t/:id', release: '0.5.0' });
    expect(Object.keys(p).sort()).toEqual(['message', 'release', 'route', 'source', 'stack', 't', 'type']);
  });
  it('error non-Error (string / objek tanpa nama) tidak melempar', () => {
    expect(buildClientError('unhandledrejection', 'str', '/app').message).toBe('str');
    expect(buildClientError('unhandledrejection', undefined, '/app').type).toBe('Error');
    expect(buildClientError('unhandledrejection', { a: 1 }, '/app').message).toBe('');
  });
});

describe('shouldIgnoreError', () => {
  it('kebisingan diabaikan', () => {
    expect(shouldIgnoreError(new Error('ResizeObserver loop completed with undelivered notifications.'))).toBe(true);
    expect(shouldIgnoreError('Script error.')).toBe(true);
    expect(shouldIgnoreError(new TypeError('Failed to fetch'))).toBe(true);
    expect(shouldIgnoreError(new Error('Failed to fetch dynamically imported module: x'))).toBe(true);
    expect(shouldIgnoreError(Object.assign(new Error('Not found'), { status: 404 }))).toBe(true);
    expect(shouldIgnoreError(new Error('x'), 'chrome-extension://abc/inject.js')).toBe(true);
  });
  it('bug asli & 5xx dilaporkan', () => {
    expect(shouldIgnoreError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(shouldIgnoreError(Object.assign(new Error('x'), { status: 500 }))).toBe(false);
  });
});

describe('installClientErrors', () => {
  function fakeWin() {
    const l: Record<string, (e: any) => void> = {};
    return { l, win: { addEventListener: (n: string, f: any) => (l[n] = f), removeEventListener: (n: string) => delete l[n] } as any };
  }
  it('error & unhandledrejection → payload ter-scrub; lepas listener', () => {
    const { l, win } = fakeWin();
    const out: any[] = [];
    const off = installClientErrors((p) => out.push(p), () => '/app/library', '1.0', win);
    l.error!({ error: new Error('gagal budi@contoh.id'), message: 'x', filename: 'https://x/a.js' });
    l.error!({ message: '', error: null }); // error resource: diabaikan
    l.unhandledrejection!({ reason: new RangeError('r') });
    l.unhandledrejection!({ reason: new TypeError('Failed to fetch') });
    expect(out).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain('budi@contoh.id');
    expect(out[0]).toMatchObject({ source: 'onerror', route: '/app/library', release: '1.0' });
    expect(out[1]).toMatchObject({ source: 'unhandledrejection', type: 'RangeError' });
    off();
    expect(Object.keys(l)).toHaveLength(0);
  });
});
