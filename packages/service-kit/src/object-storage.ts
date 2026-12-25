import { createHash, createHmac, randomUUID } from 'node:crypto';
import { constants as fsConst, createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import { bumpCounter } from './metrics.js';
import { isIP } from 'node:net';
import { guardedLookup, isPrivateIp } from './egress.js';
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
  /** Batas waktu tiap request ke bucket (ms). Bawaan 60 dtk (aliran besar); probe uji memakai batas pendek. */
  requestTimeoutMs?: number;
  /** Resolver DNS untuk koneksi ke bucket (mis. `guardedLookup` → tolak alamat privat pada koneksi yang sama, anti DNS rebinding). */
  lookup?: (hostname: string, options: any, callback: (...a: any[]) => void) => void;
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

export interface ListedObject {
  key: string;
  size: number;
}
export interface ListPage {
  objects: ListedObject[];
  isTruncated: boolean;
  nextToken?: string;
}
/** Batas badan satu halaman List (1000 kunci × ≤1 KiB + XML ≈ <2 MiB). */
export const LIST_BODY_MAX = 8 * 1024 * 1024;

async function readCapped(res: http.IncomingMessage, cap: number): Promise<string> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of res) {
    parts.push(c as Buffer);
    if ((n += (c as Buffer).length) > cap) {
      res.destroy();
      throw new ObjectStoreError('LIST: badan respons terlalu besar', 502);
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

const XML_ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlUnescape = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return XML_ENT[e.toLowerCase()] ?? m;
  });
const urlDecode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** Parser ringan hasil ListObjectsV2 (tanpa pustaka XML): hanya <Contents><Key><Size>, IsTruncated, NextContinuationToken. Kunci di-decode (encoding-type=url). */
export function parseListPage(xml: string): ListPage {
  if (!/<ListBucketResult[\s>]/.test(xml)) throw new ObjectStoreError('LIST: respons bukan ListBucketResult', 502);
  const objects: ListedObject[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]!);
    const size = /<Size>(\d+)<\/Size>/.exec(m[1]!);
    if (key) objects.push({ key: urlDecode(xmlUnescape(key[1]!)), size: size ? Number(size[1]) : 0 });
  }
  const trunc = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const tok = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  return { objects, isTruncated: trunc, nextToken: tok ? xmlUnescape(tok[1]!) : undefined };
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
  private request(method: string, key: string, opts: { headers?: Record<string, string>; body?: Readable | Buffer; length?: number; query?: Record<string, string> } = {}): Promise<http.IncomingMessage> {
    const date = amzDate(this.now());
    const t = this.target(this.base, key);
    const payloadHash = 'UNSIGNED-PAYLOAD';
    const headers: Record<string, string> = { host: t.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': date };
    for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
    if (opts.length !== undefined) headers['content-length'] = String(opts.length);
    const query = opts.query ?? {};
    const { signature, signedHeaders, scope } = signatureOf({ method, path: t.path, query, headers, payloadHash }, this.cfg.secretAccessKey, this.cfg.region, date);
    const qs = Object.keys(query)
      .sort()
      .map((k) => `${awsEncode(k)}=${awsEncode(query[k]!)}`)
      .join('&');
    const { host: _h, ...send } = headers;
    send.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const mod = this.base.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request({ method, host: this.cfg.pathStyle !== false ? this.base.hostname : `${this.cfg.bucket}.${this.base.hostname}`, port: this.base.port || undefined, path: qs ? `${t.path}?${qs}` : t.path, headers: { ...send, host: t.host }, timeout: this.cfg.requestTimeoutMs ?? 60_000, ...(this.cfg.lookup ? { lookup: this.cfg.lookup } : {}) }, resolve);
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
    for await (const c of res) {
      parts.push(c as Buffer);
      // Endpoint tak tepercaya bisa mengirim badan galat tanpa akhir: cukup 4 KiB pertama, lalu putus.
      if ((n += (c as Buffer).length) >= 4096) {
        res.destroy();
        break;
      }
    }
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

  /**
   * Satu halaman ListObjectsV2 (butuh izin s3:ListBucket). Badan respons dibatasi (`LIST_BODY_MAX`): endpoint tak tepercaya tidak bisa
   * membanjiri memori. 403 → ObjectStoreError(status 403, "AccessDenied"); pemanggil memetakan ke "izin List belum diberikan".
   */
  async listPage(o: { prefix?: string; continuationToken?: string; maxKeys?: number } = {}): Promise<ListPage> {
    const query: Record<string, string> = { 'list-type': '2', 'encoding-type': 'url', 'max-keys': String(Math.min(1000, Math.max(1, o.maxKeys ?? 1000))) };
    if (o.prefix) query.prefix = o.prefix;
    if (o.continuationToken) query['continuation-token'] = o.continuationToken;
    const res = await this.request('GET', '', { query });
    if (res.statusCode !== 200) throw new ObjectStoreError(`LIST: ${res.statusCode} ${await ObjectStore.errCode(res)}`, res.statusCode ?? 502);
    return parseListPage(await readCapped(res, LIST_BODY_MAX));
  }

  /**
   * Telusuri seluruh objek (paginasi dengan continuation token). Generator per halaman → memori O(1 halaman). `maxPages` = pagar keras
   * (bawaan 5000 ≈ 5 juta objek): terlampaui → generator berhenti dan `info.truncated` bernilai true (hasil sebagian, bukan galat).
   */
  async *listObjects(o: { prefix?: string; maxPages?: number; maxKeys?: number } = {}, info: { pages: number; truncated: boolean } = { pages: 0, truncated: false }): AsyncGenerator<ListedObject[], void, void> {
    const maxPages = o.maxPages ?? 5000;
    let token: string | undefined;
    for (;;) {
      if (info.pages >= maxPages) {
        info.truncated = true;
        return;
      }
      const page = await this.listPage({ prefix: o.prefix, continuationToken: token, maxKeys: o.maxKeys });
      info.pages++;
      yield page.objects;
      if (!page.isTruncated) return;
      // Vendor yang menjawab IsTruncated tanpa token (atau token yang sama) akan membuat loop tanpa akhir → gagal-tertutup.
      if (!page.nextToken || page.nextToken === token) throw new ObjectStoreError('LIST: continuation token tidak valid dari vendor', 502);
      token = page.nextToken;
    }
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

/** Pembaca nilai konfigurasi (env atau integrasi dasbor). */
export type StorageGetter = (key: string) => string | undefined;

/** Bangun ObjectStore dari pembaca nilai. Salah konfigurasi → lempar (gagal-tertutup). */
export function buildS3Store(get: StorageGetter, prod: boolean, requestTimeoutMs?: number, opts: { guardEgress?: boolean } = {}): ObjectStore {
  const need = (n: string) => {
    const v = get(n)?.trim();
    if (!v) throw new Error(`STORAGE_DRIVER=s3 membutuhkan ${n}`);
    return v;
  };
  const endpoint = need('S3_ENDPOINT');
  if (prod && !endpoint.startsWith('https://')) throw new Error('S3_ENDPOINT wajib https:// di produksi');
  if (opts.guardEgress) {
    // IP literal tidak melewati `lookup` saat connect → periksa di sini (pasangan guardedLookup untuk nama host).
    let h = '';
    try {
      h = new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
    } catch {
      throw new Error('S3_ENDPOINT bukan URL yang valid');
    }
    if (isIP(h) && isPrivateIp(h)) throw Object.assign(new Error('S3_ENDPOINT mengarah ke alamat internal/privat'), { code: 'EPRIVATEADDR' });
  }
  const pubEp = get('S3_PUBLIC_ENDPOINT')?.trim();
  if (prod && pubEp && !pubEp.startsWith('https://')) throw new Error('S3_PUBLIC_ENDPOINT wajib https:// di produksi');
  return new ObjectStore({
    endpoint,
    publicEndpoint: pubEp || undefined,
    region: get('S3_REGION')?.trim() || 'auto',
    bucket: need('S3_BUCKET'),
    accessKeyId: need('S3_ACCESS_KEY_ID'),
    secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
    pathStyle: (get('S3_PATH_STYLE') ?? '1').trim() !== '0',
    presignTtlS: Math.min(3600, Math.max(60, Number(get('S3_PRESIGN_TTL_S')) || 900)),
    requestTimeoutMs,
    ...(opts.guardEgress ? { lookup: guardedLookup } : {}),
  });
}
const isProdEnv = (env: NodeJS.ProcessEnv) => !['', 'development', 'dev', 'test'].includes((env.NODE_ENV ?? '').trim().toLowerCase());

/** Driver dari env: `STORAGE_DRIVER=local` (bawaan) → null; `s3` → ObjectStore. Salah konfigurasi → lempar saat start (gagal-tertutup). */
export function createObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore | null {
  const driver = (env.STORAGE_DRIVER ?? 'local').trim().toLowerCase();
  if (driver === 'local' || driver === '') return null;
  if (driver !== 's3') throw new Error(`STORAGE_DRIVER tidak dikenal: ${driver} (local|s3)`);
  return buildS3Store((k) => env[k], isProdEnv(env));
}

/** Kebijakan percobaan baca dasbor saat start: dev cepat (6× / 2 dtk); produksi ±60 dtk dengan backoff (1,2,4,8,15,15,15 dtk); uji 1×. */
export function storageStartPolicy(env: NodeJS.ProcessEnv = process.env): { attempts: number; delaysMs: number[] } {
  if (env.VITEST || (env.NODE_ENV ?? '').trim().toLowerCase() === 'test') return { attempts: 1, delaysMs: [0] };
  if (isProdEnv(env)) return { attempts: 8, delaysMs: [1000, 2000, 4000, 8000, 15000, 15000, 15000] };
  return { attempts: 6, delaysMs: [2000] };
}

/** Keadaan penyimpanan yang AKTIF di proses ini (tidak berubah sampai restart). Tanpa rahasia. */
export interface StorageRuntime {
  store: ObjectStore | null;
  driver: 'local' | 's3';
  /** dashboard = konfigurasi Platform → Integrasi; env = STORAGE_DRIVER/S3_*. */
  source: 'dashboard' | 'env';
  /** Terisi bila dasbor tidak bisa dibaca saat start sehingga env dipakai. */
  fallback_reason?: 'platform_unreachable';
  bucket?: string;
  /** Hanya host (tanpa path/kredensial). */
  endpoint_host?: string;
  region?: string;
  path_style?: boolean;
  started_at: string;
}

export interface ResolveOptions {
  service: string;
  env?: NodeJS.ProcessEnv;
  /** Pembaca integrasi `storage` yang MELEMPAR bila platform tak terjangkau. */
  fetchConfig: () => Promise<{ provider: string; config: Record<string, string>; secrets: Record<string, string> } | null>;
  attempts?: number;
  delayMs?: number;
  /** Jeda per percobaan (ms), menggantikan `delayMs` bila diisi (backoff). */
  delaysMs?: number[];
  /**
   * true = platform tak terjangkau setelah semua percobaan → LEMPAR (service gagal start; restart policy mengulang).
   * Bawaan: otomatis true di produksi kecuali `STORAGE_ALLOW_ENV_FALLBACK=1`; false di dev (fallback env + peringatan).
   */
  strict?: boolean;
  warn?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Tentukan driver SEKALI saat start (tidak ada hot-swap — berisiko memecah data). Prioritas: dasbor > env.
 * Platform tak terjangkau setelah beberapa percobaan → env + peringatan (service tidak boleh gagal start karena platform mati).
 */
export async function resolveObjectStore(o: ResolveOptions): Promise<StorageRuntime> {
  const env = o.env ?? process.env;
  const warn = o.warn ?? ((m: string) => console.warn(m));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = Math.max(1, o.attempts ?? 1);
  let cfg: Awaited<ReturnType<ResolveOptions['fetchConfig']>> = null;
  let unreachable = false;
  for (let i = 0; i < attempts; i++) {
    try {
      cfg = await o.fetchConfig();
      unreachable = false;
      break;
    } catch {
      unreachable = true;
      if (i < attempts - 1) await sleep(o.delaysMs?.[i] ?? o.delaysMs?.[o.delaysMs.length - 1] ?? o.delayMs ?? 2000);
    }
  }
  const startedAt = new Date().toISOString();
  const describe = (store: ObjectStore | null, source: 'dashboard' | 'env', get: StorageGetter): StorageRuntime => {
    if (!store) return { store, driver: 'local', source, started_at: startedAt };
    let host: string | undefined;
    try {
      host = new URL(get('S3_ENDPOINT')!.trim()).host;
    } catch {
      host = undefined;
    }
    return { store, driver: 's3', source, bucket: store.bucket, endpoint_host: host, region: get('S3_REGION')?.trim() || 'auto', path_style: (get('S3_PATH_STYLE') ?? '1').trim() !== '0', started_at: startedAt };
  };
  if (cfg) {
    const get: StorageGetter = (k) => cfg!.secrets[k] || cfg!.config[k] || undefined;
    if (cfg.provider === 'local') return describe(null, 'dashboard', get);
    // Endpoint dari dasbor (bukan env operator): di produksi koneksi ke alamat privat ditolak pada saat connect (SSRF/DNS rebinding).
    if (cfg.provider === 's3') return describe(buildS3Store(get, isProdEnv(env), undefined, { guardEgress: isProdEnv(env) }), 'dashboard', get);
    throw new Error(`Integrasi storage: provider tidak dikenal (${cfg.provider})`);
  }
  const prod = isProdEnv(env);
  const emergency = env.STORAGE_ALLOW_ENV_FALLBACK === '1';
  if (unreachable && (o.strict ?? (prod && !emergency)))
    throw new Error(`[${o.service}] platform tidak terjangkau: konfigurasi storage dasbor tidak dapat dibaca dan fallback ke env dilarang di produksi (driver bisa salah → data terbelah). Pastikan service platform berjalan; service akan dimulai ulang. Darurat: STORAGE_ALLOW_ENV_FALLBACK=1.`);
  if (unreachable && prod)
    warn(`[${o.service}] PERINGATAN KERAS: platform tidak terjangkau dan STORAGE_ALLOW_ENV_FALLBACK=1 — memakai env (STORAGE_DRIVER) TANPA membaca konfigurasi dasbor. Bila dasbor memakai bucket berbeda, berkas bisa terbelah. Hapus env darurat dan restart ${o.service} setelah platform pulih.`);
  else if (unreachable) warn(`[${o.service}] platform tidak terjangkau saat start — konfigurasi storage dasbor tidak terbaca, memakai env (STORAGE_DRIVER). Restart ${o.service} bila dasbor sudah mengatur storage.`);
  const store = createObjectStore(env);
  const rt = describe(store, 'env', (k) => env[k]);
  if (unreachable) rt.fallback_reason = 'platform_unreachable';
  return rt;
}

export interface ProbeStep {
  step: 'put' | 'head' | 'get' | 'delete' | 'presign';
  ok: boolean;
  ms: number;
  message: string;
  message_en: string;
}
export interface ProbeResult {
  ok: boolean;
  failed_step: ProbeStep['step'] | null;
  steps: ProbeStep[];
  message: string;
  message_en: string;
}

const NET_HINTS: Record<string, [string, string]> = {
  ENOTFOUND: ['host endpoint tidak ditemukan (periksa alamat endpoint)', 'endpoint host not found (check the endpoint address)'],
  ECONNREFUSED: ['koneksi ditolak (periksa endpoint/port)', 'connection refused (check endpoint/port)'],
  ETIMEDOUT: ['waktu habis menghubungi endpoint', 'timed out reaching the endpoint'],
  ECONNRESET: ['koneksi diputus endpoint', 'connection reset by endpoint'],
  CERT_HAS_EXPIRED: ['sertifikat TLS endpoint kedaluwarsa', 'endpoint TLS certificate expired'],
  DEPTH_ZERO_SELF_SIGNED_CERT: ['sertifikat TLS endpoint tidak tepercaya (self-signed)', 'endpoint TLS certificate not trusted (self-signed)'],
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: ['sertifikat TLS endpoint tidak tepercaya', 'endpoint TLS certificate not trusted'],
  ERR_TLS_CERT_ALTNAME_INVALID: ['nama sertifikat TLS tidak cocok dengan host endpoint', 'TLS certificate name does not match the endpoint host'],
  EPRIVATEADDR: ['endpoint me-resolve ke alamat internal/privat — ditolak', 'endpoint resolves to an internal/private address — refused'],
  EPROTO: ['kegagalan protokol TLS (http/https tertukar?)', 'TLS protocol failure (http/https mixed up?)'],
};
/** Terjemah galat probe ke pesan ID/EN yang aman: tanpa host, kunci, atau isi respons mentah. */
export function describeStorageError(e: unknown): [string, string] {
  const status = e instanceof ObjectStoreError ? e.status : undefined;
  const msg = e instanceof Error ? e.message : '';
  const code = (e as { code?: string } | null)?.code ?? '';
  if (status === 403 || /\b(SignatureDoesNotMatch|InvalidAccessKeyId|AccessDenied)\b/.test(msg)) {
    if (/SignatureDoesNotMatch/.test(msg)) return ['tanda tangan ditolak: secret key atau region salah (atau gaya alamat path/virtual keliru)', 'signature rejected: wrong secret key or region (or path/virtual-host style mismatch)'];
    if (/InvalidAccessKeyId/.test(msg)) return ['Access key ID tidak dikenal oleh vendor', 'access key ID not recognised by the vendor'];
    return ['akses ditolak (403): kunci tidak berizin pada bucket ini', 'access denied (403): the key lacks permission on this bucket'];
  }
  if (/NoSuchBucket/.test(msg) || status === 404) return ['bucket tidak ditemukan (periksa nama bucket / gaya alamat)', 'bucket not found (check bucket name / addressing style)'];
  if (/timeout/i.test(msg)) return NET_HINTS.ETIMEDOUT!;
  if (NET_HINTS[code]) return NET_HINTS[code]!;
  if (status) return [`vendor membalas status ${status}${/^[A-Za-z]+$/.test(msg.split(' ')[1] ?? '') ? ` (${msg.split(' ')[1]})` : ''}`, `vendor replied with status ${status}`];
  return ['gagal menghubungi endpoint', 'failed to reach the endpoint'];
}

/**
 * Probe nyata ke bucket: PUT objek kecil di `_rave-probe/`, HEAD, GET (isi dicocokkan), DELETE, lalu cek presigned PUT bisa dibuat.
 * Berhenti pada langkah pertama yang gagal; objek probe dibersihkan best-effort. Tidak pernah menyentuh prefiks data nyata.
 */
export async function probeObjectStore(store: ObjectStore, opts: { now?: () => number; nonce?: string } = {}): Promise<ProbeResult> {
  const now = opts.now ?? Date.now;
  const key = `_rave-probe/${opts.nonce ?? `${now().toString(36)}-${randomUUID()}`}.txt`;
  const body = Buffer.from(`rave-probe ${new Date().toISOString()}`);
  const steps: ProbeStep[] = [];
  const run = async (step: ProbeStep['step'], okMsg: [string, string], fn: () => Promise<string | null>): Promise<boolean> => {
    const t0 = now();
    try {
      const problem = await fn();
      if (problem) {
        steps.push({ step, ok: false, ms: now() - t0, message: problem, message_en: problem });
        return false;
      }
      steps.push({ step, ok: true, ms: now() - t0, message: okMsg[0], message_en: okMsg[1] });
      return true;
    } catch (e) {
      const [id, en] = describeStorageError(e);
      steps.push({ step, ok: false, ms: now() - t0, message: id, message_en: en });
      return false;
    }
  };
  const ok =
    (await run('put', ['PUT objek uji berhasil', 'PUT test object succeeded'], async () => (await store.put(key, body, body.length, 'text/plain'), null))) &&
    (await run('head', ['HEAD berhasil', 'HEAD succeeded'], async () => {
      const i = await store.head(key);
      return i ? (i.size === body.length ? null : 'ukuran objek tidak cocok') : 'HEAD tidak menemukan objek yang baru ditulis (izin Head/List kurang?)';
    })) &&
    (await run('get', ['GET berhasil, isi cocok', 'GET succeeded, content matches'], async () => {
      const o = await store.get(key);
      if (!o) return 'GET tidak menemukan objek yang baru ditulis (izin Get kurang?)';
      const parts: Buffer[] = [];
      let n = 0;
      for await (const c of o.stream) {
        parts.push(c as Buffer);
        // Endpoint tak tepercaya bisa mengirim isi tanpa akhir: berhenti begitu melewati ukuran objek uji.
        if ((n += (c as Buffer).length) > body.length) {
          o.stream.destroy();
          break;
        }
      }
      return Buffer.concat(parts).equals(body) ? null : 'isi objek berbeda dari yang ditulis';
    })) &&
    (await run('delete', ['DELETE berhasil', 'DELETE succeeded'], async () => (await store.delete(key), null))) &&
    (await run('presign', ['URL presigned PUT dapat dibuat', 'presigned PUT URL can be generated'], async () => {
      const p = store.presignPut(`_rave-probe/presign.txt`, 'text/plain', 1);
      return /^https?:\/\/\S+X-Amz-Signature=[0-9a-f]{64}$/.test(p.url) ? null : 'URL presigned tidak valid';
    }));
  // Gagal sebelum langkah DELETE: jangan tinggalkan objek uji. Termasuk PUT yang gagal di sisi klien (timeout/putus) — objeknya
  // bisa saja sudah tersimpan di bucket. DELETE objek yang tidak ada aman (204/404).
  if (!ok && !steps.some((s) => s.step === 'delete')) await store.delete(key).catch(() => undefined);
  const failed = steps.find((s) => !s.ok) ?? null;
  return {
    ok,
    failed_step: failed?.step ?? null,
    steps,
    message: ok ? 'Bucket dapat dipakai: PUT, HEAD, GET, DELETE, dan presigned PUT lolos.' : `Gagal pada langkah ${failed!.step.toUpperCase()}: ${failed!.message}.`,
    message_en: ok ? 'Bucket is usable: PUT, HEAD, GET, DELETE and presigned PUT all passed.' : `Failed at step ${failed!.step.toUpperCase()}: ${failed!.message_en}.`,
  };
}

/** Prefiks yang dipantau pada kapasitas bucket; objek lain dijumlah ke `other`. */
export const USAGE_PREFIXES = ['uploads/', 'incoming/', 'invoices/', '_rave-probe/'] as const;
export interface PrefixUsage {
  prefix: string;
  bytes: number;
  objects: number;
}
export interface BucketUsage {
  objects: number;
  bytes: number;
  by_prefix: PrefixUsage[];
  pages: number;
  /** true = batas halaman/waktu tercapai: angka adalah batas bawah. */
  partial: boolean;
}

/**
 * Pemakaian bucket = jumlah ukuran objek (ListObjectsV2; S3 tidak punya API kapasitas/kuota standar). Berat pada bucket besar →
 * HANYA dipanggil dari job latar belakang, bukan dari request admin. Pagar: `maxPages` (bawaan 5000) dan `maxMs` (bawaan 10 menit).
 */
export async function measureBucketUsage(store: ObjectStore, o: { maxPages?: number; maxMs?: number; now?: () => number } = {}): Promise<BucketUsage> {
  const now = o.now ?? Date.now;
  const deadline = now() + (o.maxMs ?? 10 * 60_000);
  const acc = new Map<string, PrefixUsage>([...USAGE_PREFIXES, 'other'].map((p) => [p, { prefix: p, bytes: 0, objects: 0 }]));
  const info = { pages: 0, truncated: false };
  let objects = 0;
  let bytes = 0;
  let partial = false;
  for await (const page of store.listObjects({ maxPages: o.maxPages }, info)) {
    for (const ob of page) {
      const p = USAGE_PREFIXES.find((x) => ob.key.startsWith(x)) ?? 'other';
      const e = acc.get(p)!;
      e.bytes += ob.size;
      e.objects += 1;
      bytes += ob.size;
      objects += 1;
    }
    if (now() > deadline) {
      partial = true;
      break;
    }
  }
  return { objects, bytes, by_prefix: [...acc.values()], pages: info.pages, partial: partial || info.truncated };
}
