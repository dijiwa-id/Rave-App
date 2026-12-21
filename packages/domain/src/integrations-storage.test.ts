import { describe, expect, it } from 'vitest';
import { INTEGRATION_KINDS, INTEGRATION_PROVIDERS, validateIntegration } from './integrations.js';

const base = { S3_ENDPOINT: 'https://s3.example.id', S3_BUCKET: 'rave-media', S3_ACCESS_KEY_ID: 'AKIA123' };
const sec = new Set(['S3_SECRET_ACCESS_KEY']);

describe('integrasi storage', () => {
  it('terdaftar: provider local (inert) dan s3; kunci field = nama env', () => {
    expect(INTEGRATION_KINDS).toContain('storage');
    expect(Object.keys(INTEGRATION_PROVIDERS.storage)).toEqual(['local', 's3']);
    expect(INTEGRATION_PROVIDERS.storage.local!.inert).toBe(true);
    expect(INTEGRATION_PROVIDERS.storage.s3!.fields.map((f) => f.key)).toEqual(['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_PUBLIC_ENDPOINT', 'S3_PATH_STYLE', 'S3_PRESIGN_TTL_S']);
    expect(INTEGRATION_PROVIDERS.storage.s3!.fields.filter((f) => f.type === 'secret').map((f) => f.key)).toEqual(['S3_SECRET_ACCESS_KEY']);
    expect(INTEGRATION_PROVIDERS.storage.s3!.fields.find((f) => f.key === 'S3_REGION')!.default).toBe('auto');
    expect(INTEGRATION_PROVIDERS.storage.s3!.fields.find((f) => f.key === 'S3_REGION')!.hint).toMatch(/Dahono/);
  });
  it('s3 valid; local tanpa field valid', () => {
    expect(validateIntegration('storage', 's3', base, sec)).toEqual([]);
    expect(validateIntegration('storage', 'local', {}, new Set())).toEqual([]);
  });
  it('field wajib kosong ditolak (termasuk secret)', () => {
    const e = validateIntegration('storage', 's3', {}, new Set());
    expect(e.map((x) => x.path)).toEqual(expect.arrayContaining(['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']));
  });
  it('endpoint harus https (http hanya localhost) dan tanpa user:pass', () => {
    expect(validateIntegration('storage', 's3', { ...base, S3_ENDPOINT: 'http://s3.example.id' }, sec).map((x) => x.path)).toContain('S3_ENDPOINT');
    expect(validateIntegration('storage', 's3', { ...base, S3_ENDPOINT: 'http://127.0.0.1:9000' }, sec)).toEqual([]);
    expect(validateIntegration('storage', 's3', { ...base, S3_ENDPOINT: 'https://u:p@s3.example.id' }, sec).map((x) => x.path)).toContain('S3_ENDPOINT');
  });
  it('bucket, region, TTL, gaya alamat divalidasi', () => {
    const paths = (c: Record<string, string>) => validateIntegration('storage', 's3', { ...base, ...c }, sec).map((x) => x.path);
    expect(paths({ S3_BUCKET: 'Bad_Bucket' })).toContain('S3_BUCKET');
    expect(paths({ S3_REGION: 'ap southeast' })).toContain('S3_REGION');
    expect(paths({ S3_REGION: 'ap-southeast-3' })).toEqual([]);
    expect(paths({ S3_PRESIGN_TTL_S: '30' })).toContain('S3_PRESIGN_TTL_S');
    expect(paths({ S3_PRESIGN_TTL_S: '7200' })).toContain('S3_PRESIGN_TTL_S');
    expect(paths({ S3_PRESIGN_TTL_S: 'abc' })).toContain('S3_PRESIGN_TTL_S');
    expect(paths({ S3_PRESIGN_TTL_S: '900' })).toEqual([]);
    expect(paths({ S3_PATH_STYLE: '2' })).toContain('S3_PATH_STYLE');
    expect(paths({ S3_PATH_STYLE: '0' })).toEqual([]);
  });
  it('field asing ditolak', () => {
    expect(validateIntegration('storage', 's3', { ...base, FOO: 'x' }, sec).map((x) => x.path)).toContain('FOO');
  });
});
