import { createHash, createHmac } from 'node:crypto';
import { constants as fsConst, createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import { bumpCounter } from './metrics.js';
import { pipeline } from 'node:stream/promises';

/**
 * Adapter object storage S3-compatible (ADR-0006). SigV4 ditulis sendiri dengan node:crypto — tanpa aws-sdk (RAM VPS 2 GB).
 * Hanya operasi yang dibutuhkan: PUT/GET(Range)/HEAD/DELETE + presigned PUT/GET. Driver `local` = tidak ada bucket
 * (`createObjectStore` mengembalikan null → kode pemanggil mempertahankan perilaku disk lokal persis seperti sebelumnya).
 */

export interface S3Config {
  endpoint: string; // mis. https://<acct>.r2.cloudflarestorage.com atau http://127.0.0.1:9000 (MinIO dev)
  /** Endpoint yang dijangkau BROWSER untuk URL presigned (bila berbeda dari endpoint internal). Bawaan: endpoint. */
  publicEndpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** path-style (`host/bucket/key`, bawaan; wajib utk MinIO) atau virtual-hosted (`bucket.host/key`). */
  pathStyle?: boolean;
  presignTtlS?: number;
}

const sha256hex = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
const hmac = (key: string | Buffer, d: string) => createHmac('sha256', key).update(d).digest();
/** RFC 3986 (AWS): hanya A-Za-z0-9-_.~ yang tidak di-encode. */
export const awsEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (p: string) => p.split('/').map(awsEncode).join('/');
export const amzDate = (d: Date) => d.toISOString().replace(/[-:]|\.\d{3}/g, '');

export function signingKey(secret: string, date8: string, region: string, service = 's3'): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date8), region), service), 'aws4_request');
}

export interface CanonicalInput {
  method: string;
  path: string; // sudah ter-encode
  query: Record<string, string>;
  headers: Record<string, string>; // nama huruf kecil; hanya yang ikut ditandatangani
  payloadHash: string;
}

export function canonicalRequest(i: CanonicalInput): { text: string; signedHeaders: string } {
  const names = Object.keys(i.headers).sort();
  const q = Object.keys(i.query)
    .sort()
    .map((k) => `${awsEncode(k)}=${awsEncode(i.query[k]!)}`)
    .join('&');
  const ch = names.map((n) => `${n}:${i.headers[n]!.trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  return { text: [i.method, i.path, q, ch, signedHeaders, i.payloadHash].join('\n'), signedHeaders };
}

export function signatureOf(c: CanonicalInput, secret: string, region: string, date: string): { signature: string; signedHeaders: string; scope: string } {
  const { text, signedHeaders } = canonicalRequest(c);
  const date8 = date.slice(0, 8);
  const scope = `${date8}/${region}/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', date, scope, sha256hex(text)].join('\n');
  return { signature: createHmac('sha256', signingKey(secret, date8, region)).update(sts).digest('hex'), signedHeaders, scope };
}

/**
 * MD5 hex isi berkas (stream). Dibuka dengan O_NOATIME bila diizinkan (pemilik berkas) agar membaca untuk checksum tidak
 * menggeser atime yang dipakai LRU eviction; bila ditolak (EPERM) jatuh ke pembukaan biasa.
 */
export async function md5File(path: string): Promise<string> {
  let fh;
  try {
    fh = await open(path, fsConst.O_RDONLY | (fsConst.O_NOATIME ?? 0));
  } catch {
    fh = await open(path, fsConst.O_RDONLY);
  }
  const h = createHash('md5');
  try {
    for await (const c of fh.createReadStream({ autoClose: false })) h.update(c as Buffer);
  } finally {
    await fh.close();
  }
  return h.digest('hex');
}

/** ETag objek PUT tunggal = MD5 hex (S3/R2/MinIO). Multipart (`-N`) / SSE-KMS/SSE-C bukan MD5 → null. */
export const etagMd5 = (etag: string | null | undefined): string | null =>
  etag && /^"?[0-9a-f]{32}"?$/i.test(etag) ? etag.replace(/"/g, '').toLowerCase() : null;

export interface ObjectInfo {
  size: number;
  contentType: string | null;
  etag: string | null;
}
export interface ObjectBody {
  status: number; // 200 | 206
  headers: { contentType: string | null; contentLength: number | null; contentRange: string | null; etag: string | null };
  stream: Readable;
}
export interface PresignedPut {
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
  expires_in: number;
}

export class ObjectStoreError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class ObjectStore {
  private readonly base: URL;
  private readonly pub: URL;
  readonly bucket: string;
  readonly presignTtlS: number;
  constructor(
    private readonly cfg: S3Config,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.base = new URL(cfg.endpoint);
    this.pub = new URL(cfg.publicEndpoint ?? cfg.endpoint);
    this.bucket = cfg.bucket;
    this.presignTtlS = cfg.presignTtlS ?? 900;
  }

  private target(u: URL, key: string) {
    const ps = this.cfg.pathStyle !== false;
    const host = ps ? u.host : `${this.cfg.bucket}.${u.host}`;
    const prefix = u.pathname.replace(/\/$/, '');
    const path = `${prefix}/${ps ? `${awsEncode(this.cfg.bucket)}/` : ''}${encodePath(key)}`;
    return { host, path, origin: `${u.protocol}//${host}` };
  }

  /** URL presigned (SigV4 query). `signedHeaders` tambahan (mis. content-type) WAJIB dikirim klien persis sama. */
  presign(method: 'GET' | 'PUT', key: string, ttlS = this.presignTtlS, extra: Record<string, string> = {}, query: Record<string, string> = {}): { url: string; headers: Record<string, string> } {
    const date = amzDate(this.now());
    const t = this.target(this.pub, key);
    const headers: Record<string, string> = { host: t.host };
    for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
    const names = Object.keys(headers).sort().join(';');
    const scope = `${date.slice(0, 8)}/${this.cfg.region}/s3/aws4_request`;
    const q: Record<string, string> = {
      ...query,
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.cfg.accessKeyId}/${scope}`,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(ttlS),
      'X-Amz-SignedHeaders': names,
    };
    const { signature } = signatureOf({ method, path: t.path, query: q, headers, payloadHash: 'UNSIGNED-PAYLOAD' }, this.cfg.secretAccessKey, this.cfg.region, date);
    const qs = Object.keys(q)
      .sort()
      .map((k) => `${awsEncode(k)}=${awsEncode(q[k]!)}`)
      .join('&');
    const { host: _h, ...send } = headers;
    return { url: `${t.origin}${t.path}?${qs}&X-Amz-Signature=${signature}`, headers: send };
  }

  /** `contentLength` ikut ditandatangani: bucket menolak PUT yang ukurannya berbeda dari deklarasi (SignatureDoesNotMatch). */
  presignPut(key: string, contentType: string, contentLength: number, ttlS = this.presignTtlS): PresignedPut {
    const p = this.presign('PUT', key, ttlS, { 'content-type': contentType, 'content-length': String(contentLength) });
    return { method: 'PUT', url: p.url, headers: p.headers, expires_in: ttlS };
  }

  /** Request bertanda tangan header (Authorization). Body: Buffer kecil atau stream dengan panjang diketahui. */
  private request(method: string, key: string, opts: { headers?: Record<string, string>; body?: Readable | Buffer; length?: number } = {}): Promise<http.IncomingMessage> {
    const date = amzDate(this.now());
    const t = this.target(this.base, key);
    const payloadHash = 'UNSIGNED-PAYLOAD';
    const headers: Record<string, string> = { host: t.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': date };
    for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
    if (opts.length !== undefined) headers['content-length'] = String(opts.length);
    const { signature, signedHeaders, scope } = signatureOf({ method, path: t.path, query: {}, headers, payloadHash }, this.cfg.secretAccessKey, this.cfg.region, date);
    const { host: _h, ...send } = headers;
    send.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const mod = this.base.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request({ method, host: this.cfg.pathStyle !== false ? this.base.hostname : `${this.cfg.bucket}.${this.base.hostname}`, port: this.base.port || undefined, path: t.path, headers: { ...send, host: t.host }, timeout: 60_000 }, resolve);
      req.on('timeout', () => req.destroy(new Error('object storage timeout')));
      req.on('error', reject);
      const b = opts.body;
      if (!b) req.end();
      else if (Buffer.isBuffer(b)) req.end(b);
      else {
        b.on('error', (e) => req.destroy(e));
        b.pipe(req);
      }
    });
  }

  /** Hanya kode galat S3 (`<Code>…</Code>`) — isi XML mentah (bisa memuat nama bucket/kunci/request id) tidak ikut ke pesan. */
  private static async errCode(res: http.IncomingMessage): Promise<string> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of res) if (n < 4096) (parts.push(c as Buffer), (n += (c as Buffer).length));
    const m = /<Code>([A-Za-z0-9_.-]{1,64})<\/Code>/.exec(Buffer.concat(parts).toString('utf8'));
    return m ? m[1]! : 'unknown';
  }

  /**
   * S3/R2 tanpa izin ListBucket menjawab 403 (bukan 404) untuk kunci yang tidak ada → diperlakukan "tidak ada", TAPI kredensial/izin yang
   * salah tampil identik. Maka dihitung (`rave_objectstore_denied_total`) dan dicatat tanpa kunci objek; alert pada counter ini.
   * Pemanggil TIDAK boleh menghapus objek berdasarkan hasil null ini.
   */
  private denied(op: string): null {
    bumpCounter('rave_objectstore_denied_total', 'Respons 403 dari bucket (diperlakukan tidak ada) — periksa izin/kredensial bucket.');
    this.onDenied?.(op);
    return null;
  }
  onDenied?: (op: string) => void;

  async head(key: string): Promise<ObjectInfo | null> {
    const res = await this.request('HEAD', key);
    res.resume();
    if (res.statusCode === 404) return null;
    if (res.statusCode === 403) return this.denied('HEAD');
    if (res.statusCode !== 200) throw new ObjectStoreError(`HEAD: ${res.statusCode}`, res.statusCode ?? 502);
    return { size: Number(res.headers['content-length'] ?? 0), contentType: (res.headers['content-type'] as string) ?? null, etag: (res.headers.etag as string) ?? null };
  }

  /** GET (opsional Range). Pemanggil WAJIB menghabiskan/menghancurkan `stream`. null = tidak ada. */
  async get(key: string, range?: string, ifMatch?: string): Promise<ObjectBody | null> {
    const res = await this.request('GET', key, { headers: { ...(range ? { range } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) } });
    if (res.statusCode === 404) {
      res.resume();
      return null;
    }
    if (res.statusCode === 403) {
      res.resume();
      return this.denied('GET');
    }
    if (res.statusCode === 412) {
      res.resume();
      throw new ObjectStoreError('objek berubah sejak diperiksa (If-Match)', 412);
    }
    if (res.statusCode === 416) {
      res.resume();
      throw new ObjectStoreError('range tidak dapat dipenuhi', 416);
    }
    if (res.statusCode !== 200 && res.statusCode !== 206) throw new ObjectStoreError(`GET: ${res.statusCode} ${await ObjectStore.errCode(res)}`, res.statusCode ?? 502);
    const h = res.headers;
    return {
      status: res.statusCode,
      headers: { contentType: (h['content-type'] as string) ?? null, contentLength: h['content-length'] != null ? Number(h['content-length']) : null, contentRange: (h['content-range'] as string) ?? null, etag: (h.etag as string) ?? null },
      stream: res,
    };
  }

  async put(key: string, body: Buffer | Readable, length: number, contentType: string): Promise<void> {
    const res = await this.request('PUT', key, { body, length, headers: { 'content-type': contentType } });
    if (res.statusCode !== 200) throw new ObjectStoreError(`PUT: ${res.statusCode} ${await ObjectStore.errCode(res)}`, res.statusCode ?? 502);
    res.resume();
  }

  async putFile(key: string, path: string, contentType: string): Promise<void> {
    const st = await stat(path);
    await this.put(key, createReadStream(path), st.size, contentType);
  }

  async delete(key: string): Promise<void> {
    const res = await this.request('DELETE', key);
    res.resume();
    if (res.statusCode !== 204 && res.statusCode !== 200 && res.statusCode !== 404) throw new ObjectStoreError(`DELETE: ${res.statusCode}`, res.statusCode ?? 502);
  }

  /** Unduh objek ke berkas (ke .part lalu rename atomik). false = tidak ada. */
  async downloadTo(key: string, path: string, tmp: string): Promise<boolean> {
    const o = await this.get(key);
    if (!o) return false;
    try {
      await pipeline(o.stream, createWriteStream(tmp));
      await rename(tmp, path);
      return true;
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
}

/** Driver dari env: `STORAGE_DRIVER=local` (bawaan) → null; `s3` → ObjectStore. Salah konfigurasi → lempar saat start (gagal-tertutup). */
export function createObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore | null {
  const driver = (env.STORAGE_DRIVER ?? 'local').trim().toLowerCase();
  if (driver === 'local' || driver === '') return null;
  if (driver !== 's3') throw new Error(`STORAGE_DRIVER tidak dikenal: ${driver} (local|s3)`);
  const need = (n: string) => {
    const v = env[n]?.trim();
    if (!v) throw new Error(`STORAGE_DRIVER=s3 membutuhkan env ${n}`);
    return v;
  };
  const endpoint = need('S3_ENDPOINT');
  const prod = !['', 'development', 'dev', 'test'].includes((env.NODE_ENV ?? '').trim().toLowerCase());
  if (prod && !endpoint.startsWith('https://')) throw new Error('S3_ENDPOINT wajib https:// di produksi');
  const pubEp = env.S3_PUBLIC_ENDPOINT?.trim();
  if (prod && pubEp && !pubEp.startsWith('https://')) throw new Error('S3_PUBLIC_ENDPOINT wajib https:// di produksi');
  return new ObjectStore({
    endpoint,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT?.trim() || undefined,
    region: env.S3_REGION?.trim() || 'auto',
    bucket: need('S3_BUCKET'),
    accessKeyId: need('S3_ACCESS_KEY_ID'),
    secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
    pathStyle: (env.S3_PATH_STYLE ?? '1') !== '0',
    presignTtlS: Math.min(3600, Math.max(60, Number(env.S3_PRESIGN_TTL_S) || 900)),
  });
}
