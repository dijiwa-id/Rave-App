// Penyimpanan lokal invoice: kunci ketat, tulis wx+atomik, sapuan .part usang, tanpa traversal.
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Db } from '@rave/service-kit';
import { getOrPersistInvoicePdf, invoiceStorageKey, localBlobStore, sha256Hex, STORED_PDF_MAX_BYTES, type BlobStore } from './invoice-store.js';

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

function memStore() {
  const m = new Map<string, Buffer>();
  const calls = { get: 0, remove: 0 };
  const store: BlobStore = {
    put: async (k, d) => void m.set(k, d),
    get: async (k) => (calls.get++, m.get(k) ?? null),
    remove: async (k) => (calls.remove++, void m.delete(k)),
  };
  return { m, calls, store };
}
const fakeDb = (one: (sql: string, p: unknown[]) => Promise<any>) => ({ one }) as unknown as Db;
const PDF = Buffer.from('%PDF-1.7 z');

describe('getOrPersistInvoicePdf — pengetatan', () => {
  it('R4: size_bytes di luar batas (0, negatif, > batas, NaN) → 503 tanpa membaca objek', async () => {
    for (const size of [0, -5, STORED_PDF_MAX_BYTES + 1, 'abc']) {
      const { store, calls } = memStore();
      const db = fakeDb(async () => ({ storage_key: invoiceStorageKey(ID, sha256Hex(PDF)), sha256: sha256Hex(PDF), size_bytes: size, locale: 'id' }));
      await expect(getOrPersistInvoicePdf(db, ID, 'id', async () => PDF, { store })).rejects.toMatchObject({ status: 503 });
      expect(calls.get).toBe(0);
    }
  });
  it('INSERT gagal & tak ada baris yang menunjuk kunci → objek yatim dihapus, 503', async () => {
    const { store, m, calls } = memStore();
    const db = fakeDb(async (sql) => {
      if (sql.includes('SELECT * FROM invoice_documents WHERE invoice_id')) return null;
      if (sql.startsWith('INSERT')) throw new Error('db down');
      return null; // SELECT 1 ... WHERE storage_key → tak ada rujukan
    });
    await expect(getOrPersistInvoicePdf(db, ID, 'id', async () => PDF, { store })).rejects.toMatchObject({ status: 503 });
    expect(calls.remove).toBe(1);
    expect(m.size).toBe(0);
  });
  it('INSERT gagal tetapi ada baris yang menunjuk kunci (atau pengecekan gagal) → objek TIDAK dihapus', async () => {
    for (const refCheck of [async () => ({ x: 1 }), async () => { throw new Error('db down'); }]) {
      const { store, m, calls } = memStore();
      const db = fakeDb(async (sql) => {
        if (sql.includes('SELECT * FROM invoice_documents WHERE invoice_id')) return null;
        if (sql.startsWith('INSERT')) throw new Error('db down');
        return refCheck();
      });
      await expect(getOrPersistInvoicePdf(db, ID, 'id', async () => PDF, { store })).rejects.toMatchObject({ status: 503 });
      expect(calls.remove).toBe(0);
      expect(m.size).toBe(1);
    }
  });
});
