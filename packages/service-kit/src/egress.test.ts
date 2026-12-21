import { describe, expect, it } from 'vitest';
import { assertPublicRelay, guardedLookup, isPrivateIp, relayUrlProblem } from './egress.js';
import { maskSecret } from './integrations.js';

describe('pagar SSRF relay', () => {
  it('alamat privat/loopback/link-local/metadata terdeteksi', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '203.0.113.9', '2606:4700::1111']) expect(isPrivateIp(ip), ip).toBe(false);
  });
  it('produksi menolak host internal, termasuk nama tanpa titik (service Docker) & metadata; publik lolos', () => {
    for (const u of ['http://localhost:8080/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'http://iam:4001/internal', 'https://db.internal/x', 'https://[::1]/x', 'https://10.0.0.5/x', 'https://relay.local/x'])
      expect(relayUrlProblem(u, true), u).not.toBeNull();
    expect(relayUrlProblem('https://bsp.example.id/wa', true)).toBeNull();
    expect(relayUrlProblem('https://203.0.113.9/wa', true)).toBeNull();
  });
  it('development tidak membatasi (relay lokal e2e)', () => {
    expect(relayUrlProblem('http://127.0.0.1:9999/x', false)).toBeNull();
  });
  it('saat kirim: IP literal privat ditolak; nama yang me-resolve ke privat ditolak; di dev dilewati', async () => {
    await expect(assertPublicRelay('https://10.0.0.1/x', true)).rejects.toThrow(/internal/);
    await expect(assertPublicRelay('https://localhost/x', true)).rejects.toThrow();
    await expect(assertPublicRelay('http://127.0.0.1/x', false)).resolves.toBeUndefined();
    await expect(assertPublicRelay('https://203.0.113.9/x', true)).resolves.toBeUndefined();
  });
});

describe('maskSecret', () => {
  it('akhiran hanya bila ≥ 16 karakter', () => {
    expect(maskSecret('abcdefghijklmnop')).toBe('••••mnop');
    expect(maskSecret('shortsecret')).toBe('••••');
    expect(maskSecret('123456')).toBe('••••');
    expect(maskSecret('')).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
  });
});

describe('pagar SSRF: bentuk IPv6 alternatif & resolusi saat connect (Refs #38)', () => {
  it('IPv4 tersemat dalam IPv6 (hex-mapped, SIIT, NAT64, 6to4, compatible) dikenali privat', () => {
    // URL WHATWG menormalkan [::ffff:169.254.169.254] → [::ffff:a9fe:a9fe]; bentuk ini sebelumnya lolos.
    for (const ip of ['::ffff:a9fe:a9fe', '::ffff:7f00:1', '::7f00:1', '::127.0.0.1', '::ffff:0:a00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001::1', 'fec0::1', '0:0:0:0:0:0:0:1'])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ['::ffff:808:808', '64:ff9b::808:808', '2002:808:808::1', '2606:4700::1111', '2a00:1450::1']) expect(isPrivateIp(ip), ip).toBe(false);
    expect(relayUrlProblem('https://[::ffff:169.254.169.254]/latest', true)).not.toBeNull();
  });
  it('guardedLookup menolak nama yang me-resolve ke loopback (cek & koneksi memakai resolusi yang sama)', async () => {
    const r = await new Promise<any>((res) => guardedLookup('localhost', { all: true }, (err: any, addrs: any) => res({ err, addrs })));
    expect(r.err?.code).toBe('EPRIVATEADDR');
  });
});
