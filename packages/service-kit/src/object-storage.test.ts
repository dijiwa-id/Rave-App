import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { amzDate, canonicalRequest, createObjectStore, ObjectStore, signatureOf } from './object-storage.js';

// Vektor uji resmi dokumentasi AWS SigV4 untuk S3 (examplebucket, 2013-05-24).
const AK = 'AKIAIOSFODNN7EXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('SigV4 (vektor AWS)', () => {
  it('GET Object dengan header Range', () => {
    const r = signatureOf(
      { method: 'GET', path: '/test.txt', query: {}, headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY, 'x-amz-date': '20130524T000000Z' }, payloadHash: EMPTY },
      SK,
      'us-east-1',
      '20130524T000000Z',
    );
    expect(r.signedHeaders).toBe('host;range;x-amz-content-sha256;x-amz-date');
    expect(r.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });
  it('presigned GET (query string)', () => {
    const s = new ObjectStore({ endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket', accessKeyId: AK, secretAccessKey: SK, pathStyle: false }, () => new Date('2013-05-24T00:00:00Z'));
    const { url } = s.presign('GET', 'test.txt', 86400);
    expect(url).toContain('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    expect(url.startsWith('https://examplebucket.s3.amazonaws.com/test.txt?')).toBe(true);
  });
  it('PUT Object dengan body (payload ber-hash) — kanonik', () => {
    const c = canonicalRequest({
      method: 'PUT',
      path: '/test%24file.text',
      query: {},
      headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072', 'x-amz-date': '20130524T000000Z', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      payloadHash: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
    });
    expect(c.signedHeaders).toBe('date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class');
    const r = signatureOf(
      { method: 'PUT', path: '/test%24file.text', query: {}, headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072', 'x-amz-date': '20130524T000000Z', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, payloadHash: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072' },
      SK,
      'us-east-1',
      '20130524T000000Z',
    );
    expect(r.signature).toBe('98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
  });
  it('amzDate', () => expect(amzDate(new Date('2013-05-24T00:00:00.123Z'))).toBe('20130524T000000Z'));
});

describe('createObjectStore', () => {
  it('bawaan local → null', () => {
    expect(createObjectStore({})).toBeNull();
    expect(createObjectStore({ STORAGE_DRIVER: 'local' })).toBeNull();
  });
  it('s3 tanpa env wajib → lempar', () => {
    expect(() => createObjectStore({ STORAGE_DRIVER: 's3' })).toThrow(/S3_ENDPOINT/);
    expect(() => createObjectStore({ STORAGE_DRIVER: 'gcs' })).toThrow(/tidak dikenal/);
  });
  it('produksi wajib https', () => {
    const e = { STORAGE_DRIVER: 's3', NODE_ENV: 'production', S3_ENDPOINT: 'http://x:9000', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' };
    expect(() => createObjectStore(e)).toThrow(/https/);
    expect(() => createObjectStore({ ...e, S3_ENDPOINT: 'https://x', S3_PUBLIC_ENDPOINT: 'http://pub' })).toThrow(/S3_PUBLIC_ENDPOINT/);
    expect(createObjectStore({ ...e, NODE_ENV: 'development' })).toBeInstanceOf(ObjectStore);
  });
});

describe('ObjectStore terhadap server S3 tiruan', () => {
  const objs = new Map<string, { body: Buffer; ct: string }>();
  const seen: { method: string; auth: string }[] = [];
  let srv: http.Server;
  let store: ObjectStore;
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      seen.push({ method: req.method!, auth: String(req.headers.authorization ?? '') });
      const key = decodeURIComponent((req.url ?? '').split('?')[0]!.replace(/^\/bkt\//, ''));
      if (key.startsWith('forbidden/')) return void res.writeHead(403).end();
      if (key.startsWith('boom/')) return void res.writeHead(500).end('<Error><Code>InternalError</Code><Message>bucket rahasia-bkt key secret-name.wav</Message></Error>');
      if (req.method === 'PUT') {
        const parts: Buffer[] = [];
        req.on('data', (c) => parts.push(c));
        req.on('end', () => {
          objs.set(key, { body: Buffer.concat(parts), ct: String(req.headers['content-type']) });
          res.writeHead(200).end();
        });
        return;
      }
      const o = objs.get(key);
      if (!o) return void res.writeHead(404).end();
      if (req.method === 'DELETE') {
        objs.delete(key);
        return void res.writeHead(204).end();
      }
      if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': o.body.length, 'content-type': o.ct, etag: '"e1"' }).end();
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (m) {
        const part = o.body.subarray(Number(m[1]), Number(m[2]) + 1);
        return void res.writeHead(206, { 'content-length': part.length, 'content-range': `bytes ${m[1]}-${m[2]}/${o.body.length}` }).end(part);
      }
      const im = req.headers['if-match'];
      if (im && im !== '"e1"') return void res.writeHead(412).end();
      res.writeHead(200, { 'content-length': o.body.length, 'content-type': o.ct }).end(o.body);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    store = new ObjectStore({ endpoint: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, region: 'auto', bucket: 'bkt', accessKeyId: AK, secretAccessKey: SK });
  });
  afterAll(() => new Promise((r) => srv.close(r)));

  const read = async (s: Readable) => {
    const parts: Buffer[] = [];
    for await (const c of s) parts.push(c as Buffer);
    return Buffer.concat(parts).toString();
  };

  it('put → head → get (+Range) → delete', async () => {
    await store.put('uploads/a b.wav', Buffer.from('0123456789'), 10, 'audio/wav');
    expect(await store.head('uploads/a b.wav')).toMatchObject({ size: 10, contentType: 'audio/wav' });
    const full = await store.get('uploads/a b.wav');
    expect(full?.status).toBe(200);
    expect(await read(full!.stream)).toBe('0123456789');
    const part = await store.get('uploads/a b.wav', 'bytes=2-4');
    expect(part?.status).toBe(206);
    expect(part?.headers.contentRange).toBe('bytes 2-4/10');
    expect(await read(part!.stream)).toBe('234');
    await store.delete('uploads/a b.wav');
    expect(await store.head('uploads/a b.wav')).toBeNull();
    expect(await store.get('nope')).toBeNull();
    expect(seen.every((s) => s.auth.startsWith('AWS4-HMAC-SHA256 Credential=' + AK + '/'))).toBe(true);
  });
  it('403 = tidak ada, tetapi dihitung & dicatat tanpa kunci; 412 If-Match; galat tanpa XML mentah', async () => {
    const seen2: string[] = [];
    store.onDenied = (op) => seen2.push(op);
    expect(await store.head('forbidden/secret-name.wav')).toBeNull();
    expect(await store.get('forbidden/secret-name.wav')).toBeNull();
    expect(seen2).toEqual(['HEAD', 'GET']);
    await store.put('uploads/etag.wav', Buffer.from('abc'), 3, 'audio/wav');
    await expect(store.get('uploads/etag.wav', undefined, '"salah"')).rejects.toMatchObject({ status: 412 });
    const info = await store.head('uploads/etag.wav');
    const ok = await store.get('uploads/etag.wav', undefined, info!.etag!);
    ok!.stream.resume();
    const err = (await store.put('boom/secret-name.wav', Buffer.from('x'), 1, 'audio/wav').catch((e) => e)) as Error;
    expect(err.message).toBe('PUT: 500 InternalError');
    expect(err.message).not.toContain('secret-name');
    expect(err.message).not.toContain('<');
  });
  it('presignPut menandatangani content-type & tidak membocorkan secret', () => {
    const p = store.presignPut('incoming/x.wav', 'audio/wav', 1234, 600);
    expect(p.headers).toEqual({ 'content-type': 'audio/wav', 'content-length': '1234' });
    // content-length WAJIB ikut ditandatangani: bucket menolak PUT dengan ukuran lain dari deklarasi.
    expect(p.url).toMatch(/X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost/);
    expect(p.url).toContain('X-Amz-Expires=600');
    expect(p.url).not.toContain(SK);
  });
});
