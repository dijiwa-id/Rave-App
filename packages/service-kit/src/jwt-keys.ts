// Manajemen kunci JWT (issue #39, tahap 1 — expand). Murni lokal: TIDAK ada panggilan jaringan pada jalur verifikasi.
//
// Rancangan:
//  - Penerbit (IAM) memegang kunci privat RSA (JWT_PRIVATE_KEY_PEM / JWT_PRIVATE_KEY_FILE). `kid` = thumbprint RFC 7638
//    kunci publiknya, jadi tak perlu dikonfigurasi dan tak bisa salah ketik.
//  - Semua service memverifikasi dengan himpunan kunci publik statis: kunci aktif (turunan kunci privat bila ada) +
//    JWT_PUBLIC_JWKS / JWT_PUBLIC_JWKS_FILE (kunci aktif + kunci sebelumnya = jendela rotasi). Dibaca sekali per proses.
//    Sengaja bukan fetch JWKS dari IAM: itu menambah ketergantungan runtime antar-service (IAM mati → semua service tak bisa
//    memverifikasi kunci baru) dan permukaan SSRF/cache-poisoning; rotasi lewat deploy sudah memadai (ada runbook).
//  - Dev/test: bila tak ada kunci terkonfigurasi, pasangan kunci dibangkitkan otomatis ke storage/dev-jwt-private.pem
//    (di-gitignore, stabil antar proses). Tidak pernah di produksi (gagal-tertutup).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type JsonWebKey, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

export type SignAlg = 'HS256' | 'RS256';
export const MIN_RSA_BITS = 2048;

export interface PublicJwk {
  kty: 'RSA';
  n: string;
  e: string;
  kid: string;
  alg: 'RS256';
  use: 'sig';
}

interface KeyState {
  privateKey: KeyObject | null;
  activeKid: string | null;
  publics: Map<string, { key: KeyObject; jwk: PublicJwk }>;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEV_KEY_FILE = join(root, 'storage', 'dev-jwt-private.pem');

/** Thumbprint RFC 7638 (SHA-256, base64url) untuk RSA: {"e","kty","n"} urut abjad. */
export function rsaThumbprint(jwk: { e?: string; n?: string }): string {
  return createHash('sha256').update(JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n })).digest('base64url');
}

function normalizePem(v: string): string {
  return v.includes('\\n') ? v.replace(/\\n/g, '\n') : v;
}

function toPublic(key: KeyObject, kid?: string): { key: KeyObject; jwk: PublicJwk } {
  if (key.asymmetricKeyType !== 'rsa') throw new Error('Kunci JWT harus RSA');
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_BITS) throw new Error(`Kunci RSA JWT minimal ${MIN_RSA_BITS} bit (dapat ${bits})`);
  const j = key.export({ format: 'jwk' }) as { n: string; e: string };
  const computed = rsaThumbprint(j);
  const id = kid || computed;
  return { key, jwk: { kty: 'RSA', n: j.n, e: j.e, kid: id, alg: 'RS256', use: 'sig' } };
}

function parseJwks(raw: string, source: string): { key: KeyObject; jwk: PublicJwk }[] {
  let doc: any;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error(`${source}: bukan JSON valid`);
  }
  const keys: any[] = Array.isArray(doc?.keys) ? doc.keys : Array.isArray(doc) ? doc : [];
  return keys.map((k, i) => {
    if (!k || k.kty !== 'RSA') throw new Error(`${source}: kunci #${i} bukan RSA`);
    if (k.d || k.p || k.q || k.dp || k.dq || k.qi) throw new Error(`${source}: kunci #${i} memuat bagian privat — hanya kunci publik yang boleh`);
    if (k.alg && k.alg !== 'RS256') throw new Error(`${source}: kunci #${i} alg ${k.alg} ≠ RS256`);
    if (k.use && k.use !== 'sig') throw new Error(`${source}: kunci #${i} use ${k.use} ≠ sig`);
    const key = createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e } as JsonWebKey, format: 'jwk' });
    return toPublic(key, typeof k.kid === 'string' && k.kid ? k.kid : undefined);
  });
}

function readDevKey(): string {
  if (existsSync(DEV_KEY_FILE)) return waitForPem();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  try {
    mkdirSync(dirname(DEV_KEY_FILE), { recursive: true });
    writeFileSync(DEV_KEY_FILE, pem, { flag: 'wx', mode: 0o600 }); // 'wx': hanya satu proses yang menang balapan
    return pem;
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e;
    return waitForPem();
  }
}

/** Proses lain mungkin sedang menulis berkas — ulangi sebentar sampai PEM utuh terbaca. */
function waitForPem(): string {
  const until = Date.now() + 3000;
  for (;;) {
    const pem = readFileSync(DEV_KEY_FILE, 'utf8');
    try {
      createPrivateKey(pem);
      return pem;
    } catch (e) {
      if (Date.now() > until) throw e;
      const t = Date.now() + 20;
      while (Date.now() < t) {
        /* tunggu singkat (jalur sekali-jalan di dev) */
      }
    }
  }
}

function load(): KeyState {
  const st: KeyState = { privateKey: null, activeKid: null, publics: new Map() };
  const e = process.env;
  let pem = e.JWT_PRIVATE_KEY_PEM?.trim() ? normalizePem(e.JWT_PRIVATE_KEY_PEM.trim()) : '';
  if (!pem && e.JWT_PRIVATE_KEY_FILE?.trim()) pem = readFileSync(e.JWT_PRIVATE_KEY_FILE.trim(), 'utf8');
  const jwksRaw = e.JWT_PUBLIC_JWKS?.trim() || (e.JWT_PUBLIC_JWKS_FILE?.trim() ? readFileSync(e.JWT_PUBLIC_JWKS_FILE.trim(), 'utf8') : '');
  // Dev: tanpa konfigurasi apa pun → kunci dev otomatis. Produksi: tidak pernah.
  if (!pem && !jwksRaw && config.isDev) pem = readDevKey();
  if (pem) {
    const priv = createPrivateKey(pem);
    const p = toPublic(createPublicKey(priv));
    st.privateKey = priv;
    st.activeKid = p.jwk.kid;
    st.publics.set(p.jwk.kid, p);
  }
  if (jwksRaw) for (const p of parseJwks(jwksRaw, 'JWT_PUBLIC_JWKS')) if (!st.publics.has(p.jwk.kid)) st.publics.set(p.jwk.kid, p);
  return st;
}

let state: KeyState | null = null;
const keys = () => (state ??= load());

/** Untuk tes: buang cache agar env dibaca ulang. */
export function resetJwtKeysForTests() {
  state = null;
}

export function signAlg(): SignAlg {
  const v = (process.env.JWT_SIGN_ALG ?? 'HS256').trim().toUpperCase();
  if (v !== 'HS256' && v !== 'RS256') throw new Error(`JWT_SIGN_ALG tidak dikenal: ${process.env.JWT_SIGN_ALG} (HS256|RS256)`);
  return v;
}

/** Kunci penerbit (RS256). Melempar bila tidak terkonfigurasi — gagal-tertutup, tidak jatuh diam-diam ke HS256. */
export function activeSigningKey(): { key: KeyObject; kid: string } {
  const s = keys();
  if (!s.privateKey || !s.activeKid) throw new Error('JWT_SIGN_ALG=RS256 tetapi JWT_PRIVATE_KEY_PEM/JWT_PRIVATE_KEY_FILE tidak diset');
  return { key: s.privateKey, kid: s.activeKid };
}

/** Kunci publik untuk memverifikasi RS256 menurut `kid`; null bila tak dikenal. */
export function verificationKey(kid: string | undefined): KeyObject | null {
  if (!kid) return null;
  return keys().publics.get(kid)?.key ?? null;
}

/** Dokumen JWKS publik (hanya kunci publik: aktif + jendela rotasi). */
export function publicJwks(): { keys: PublicJwk[] } {
  return { keys: [...keys().publics.values()].map((p) => ({ ...p.jwk })) };
}
