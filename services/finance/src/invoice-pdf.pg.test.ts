// Otorisasi unduhan invoice PDF terhadap Postgres ASLI (schema acak; hanya bila RAVE_PG_TEST_URL diisi):
// pemilik Premium saja, anggota org ber-peran OWNER/ADMIN/FINANCE saja, ID asing/salah org → null (404), metode bayar terbaca.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, uuidv7, type AuthUser, type Client, type Db, type OrgRole } from '@rave/service-kit';
import { processPgEvent } from './escrow.js';
import { loadPremiumOrder, loadProOrder, premiumDoc } from './invoice-pdf.js';
import { createPremiumOrder } from './premium.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DAY = 86_400_000;

describe.skipIf(!PG_URL)('invoice PDF — otorisasi (Postgres asli)', () => {
  const schema = `inv_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const tx = <T>(fn: (c: Client) => Promise<T>) => db.tx(fn);
  const user = (sub: string, orgs: { id: string; role: OrgRole }[] = []): AuthUser => ({ sub, roles: ['user'], orgs: orgs.map((o) => ({ ...o, type: 'LABEL' })) }) as unknown as AuthUser;
  const proOrder = async (orgId: string) => {
    const id = uuidv7();
    await pool.query(
      `INSERT INTO pro_orders (id, org_id, kind, plan, cycle, status, subtotal, credit, ppn_pct, ppn, total) VALUES ($1,$2,'NEW','PRO','MONTHLY','PENDING',500000,0,11,55000,555000)`,
      [id, orgId],
    );
    return id;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn, opts?: { isolation?: string }) => {
        const c = await pool.connect();
        try {
          await c.query(opts?.isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query(`TRUNCATE premium_orders, pro_orders, invoices, pg_webhook_events, ledger_entries, ledger_transactions, outbox CASCADE`);
  });

  it('Premium: hanya pemilik; ID asing / bukan UUID → null; back office (null) boleh', async () => {
    const owner = uuidv7();
    const { order, inv } = await tx((c) => createPremiumOrder(c, { userId: owner, kind: 'NEW', plan: 'INDIVIDUAL', cycle: 'MONTHLY', dueAt: new Date(Date.now() + DAY) }));
    expect((await loadPremiumOrder(db, order.id, owner))?.id).toBe(order.id);
    expect(await loadPremiumOrder(db, order.id, uuidv7())).toBeNull();
    expect(await loadPremiumOrder(db, uuidv7(), owner)).toBeNull();
    expect(await loadPremiumOrder(db, "x' OR 1=1 --", owner)).toBeNull();
    expect((await loadPremiumOrder(db, order.id, null))?.id).toBe(order.id);
    // Setelah lunas: metode bayar dari webhook ikut terbaca untuk dicetak.
    await tx((c) => processPgEvent(c, 'sandbox', { event_id: `evt_${uuidv7()}`, intent_id: inv.id, status: 'PAID', amount: Number(inv.amount), paid_at: new Date().toISOString(), method: 'qris' } as any));
    const paid = await loadPremiumOrder(db, order.id, owner);
    expect([paid.status, paid.method]).toEqual(['PAID', 'qris']);
    const doc = premiumDoc(paid, { name: 'X', email: null });
    expect([doc.status, doc.dpp + doc.ppn, doc.total]).toEqual(['PAID', Number(inv.amount), Number(inv.amount)]);
  });

  it('Pro: OWNER/ADMIN/FINANCE org itu saja; MEMBER/VIEWER, org lain, atau org di path ≠ org pesanan → null', async () => {
    const orgA = uuidv7();
    const orgB = uuidv7();
    const id = await proOrder(orgA);
    for (const role of ['OWNER', 'ADMIN', 'FINANCE'] as OrgRole[]) expect((await loadProOrder(db, id, { orgId: orgA, user: user(uuidv7(), [{ id: orgA, role }]) }))?.id).toBe(id);
    for (const role of ['MEMBER', 'VIEWER'] as OrgRole[]) expect(await loadProOrder(db, id, { orgId: orgA, user: user(uuidv7(), [{ id: orgA, role }]) })).toBeNull();
    // Pemilik org B mencoba pesanan org A lewat path org B → null.
    expect(await loadProOrder(db, id, { orgId: orgB, user: user(uuidv7(), [{ id: orgB, role: 'OWNER' }]) })).toBeNull();
    // Path org A tanpa keanggotaan → null.
    expect(await loadProOrder(db, id, { orgId: orgA, user: user(uuidv7(), [{ id: orgB, role: 'OWNER' }]) })).toBeNull();
    expect(await loadProOrder(db, uuidv7(), { orgId: orgA, user: user(uuidv7(), [{ id: orgA, role: 'OWNER' }]) })).toBeNull();
    expect((await loadProOrder(db, id, null))?.id).toBe(id);
  });
});
