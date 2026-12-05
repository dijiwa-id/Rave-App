// #17: req.ip harus IP klien asli (dari x-forwarded-for yang ditulis gateway), tetapi header itu hanya dipercaya
// dari peer privat/loopback — klien publik tidak bisa memalsukan IP audit.
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

const TRUST = ['loopback', 'linklocal', 'uniquelocal'];
async function ipFor(remoteAddress: string, xff?: string) {
  const app = Fastify({ trustProxy: TRUST });
  app.get('/ip', async (req) => ({ ip: req.ip }));
  const r = await app.inject({ method: 'GET', url: '/ip', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {} });
  return r.json().ip as string;
}

describe('trustProxy service (#17)', () => {
  it('peer = gateway (privat) → IP klien dari x-forwarded-for', async () => {
    expect(await ipFor('172.18.0.5', '203.0.113.9')).toBe('203.0.113.9');
    expect(await ipFor('10.0.0.3', '198.51.100.7')).toBe('198.51.100.7');
    expect(await ipFor('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
  });
  it('peer publik → x-forwarded-for diabaikan (tidak bisa dipalsukan)', async () => {
    expect(await ipFor('198.51.100.20', '1.2.3.4')).toBe('198.51.100.20');
  });
  it('tanpa x-forwarded-for → IP peer', async () => {
    expect(await ipFor('172.18.0.5')).toBe('172.18.0.5');
  });
});
