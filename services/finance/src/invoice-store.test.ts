// Penyimpanan lokal invoice: kunci ketat, tulis wx+atomik, sapuan .part usang, tanpa traversal.
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { invoiceStorageKey, localBlobStore, sha256Hex } from './invoice-store.js';

const dir = mkdtempSync(join(tmpdir(), 'rave-invs-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ID = '0190b000-0000-7000-8000-0000000000a3';

describe('localBlobStore', () => {
  const s = localBlobStore(dir);
  it('put/get bolak-balik; get kunci tak ada → null', async () => {
    const b = Buffer.from('%PDF-1.7 x');
    const k = invoiceStorageKey(ID, sha256Hex(b));
    expect(await s.get(k)).toBeNull();
    await s.put(k, b);
    expect((await s.get(k))!.equals(b)).toBe(true);
  });
  it('kunci tidak ketat (traversal, bukan UUID/sha) ditolak', async () => {
    for (const k of ['invoices/../../etc/passwd', `invoices/${ID}/../x.pdf`, `invoices/abc/${'a'.repeat(64)}.pdf`, `invoices/${ID}/${'A'.repeat(64)}.pdf`, `invoices/${'0'.repeat(36)}/${'a'.repeat(64)}.pdf`]) {
      await expect(s.get(k)).rejects.toThrow(/tidak valid/);
    }
  });
  it('sisa .part > 1 jam disapu saat put berikutnya; .part baru & berkas akhir tidak disentuh', async () => {
    const d = join(dir, 'invoices', ID);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'old.part'), 'x');
    writeFileSync(join(d, 'new.part'), 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(join(d, 'old.part'), old, old);
    const b = Buffer.from('%PDF-1.7 y');
    await s.put(invoiceStorageKey(ID, sha256Hex(b)), b);
    await new Promise((r) => setTimeout(r, 100));
    const names = readdirSync(d);
    expect(names).toContain('new.part');
    expect(names).not.toContain('old.part');
    expect(names.some((n) => n.endsWith('.pdf'))).toBe(true);
  });
});
