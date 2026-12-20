// #116 tahap 2 (Postgres ASLI): email invoice lunas — satu per invoice walau webhook diulang, retry saat gagal sementara,
// SKIPPED tanpa email, tanpa duplikat saat dua worker paralel; plus audit unduhan admin & indeks audit_logs.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate, uuidv7, type Client } from '@rave/service-kit';
import { authAs, pgTestHarness } from '@rave/service-kit/testing';

const sent: any[] = [];
const render = vi.fn(async () => Buffer.from('%PDF-1.7 test'));
const contactOf = vi.fn(async (): Promise<any> => ({ email: 'budi@example.com', display_name: 'Budi', locale: 'id', suspended: false }));
let sendFail: Error | null = null;

vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  callService: async (_f: string, svc: string, path: string) => {
    if (path.includes('/contact')) return contactOf();
    if (path.includes('/premium/users/brief')) return { data: [] };
    return { name: 'Org Uji', type: 'PROMOTOR' };
  },
  sendEmail: async (m: any) => {
    if (sendFail) throw sendFail;
    sent.push(m);
    return { provider: 'log', id: `m${sent.length}` };
  },
}));
vi.mock('./invoice-pdf.js', async (orig) => ({ ...(await orig<typeof import('./invoice-pdf.js')>()), renderViaBooking: (...a: unknown[]) => (render as any)(...a) }));

import { DeliveryError } from '@rave/service-kit';
import { processPgEvent } from './escrow.js';
import { invoiceEmailJob } from './invoice-email.js';
import { invoicePdfRoutes } from './invoice-pdf.js';
import { createPremiumOrder } from './premium.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DAY = 86_400_000;

describe.skipIf(!PG_URL)('finance: email invoice lunas (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  const ctx = () => ({ db: t.db, log: { warn: () => {}, error: () => {}, info: () => {} } }) as any;
  const runJob = () => invoiceEmailJob.run(ctx());
  const tx = <T>(fn: (c: Client) => Promise<T>) => t.db.tx(fn) as Promise<T>;
  const pay = (c: Client, inv: any, eventId = `evt_${uuidv7()}`) =>
    processPgEvent(c, 'sandbox', { event_id: eventId, intent_id: inv.id, status: 'PAID', amount: Number(inv.amount), paid_at: new Date().toISOString(), method: 'qris' } as any);
  const premium = (userId = uuidv7()) => tx((c) => createPremiumOrder(c, { userId, kind: 'NEW', plan: 'INDIVIDUAL', cycle: 'MONTHLY', dueAt: new Date(Date.now() + DAY) }));
  const rows = () => t.q(`SELECT * FROM invoice_emails ORDER BY created_at`);

  beforeAll(async () => {
    t = await pgTestHarness('fiem', new URL('../migrations/', import.meta.url), (a, c) => invoicePdfRoutes(a, c as any));
  }, 60_000);
  afterAll(async () => void (await t?.close()));
  beforeEach(async () => {
    sent.length = 0;
    sendFail = null;
    render.mockClear();
    contactOf.mockClear();
    contactOf.mockResolvedValue({ email: 'budi@example.com', display_name: 'Budi', locale: 'id', suspended: false });
    await t.q(`TRUNCATE invoice_emails, premium_orders, pro_orders, invoices, pg_webhook_events, ledger_entries, ledger_transactions, outbox CASCADE`);
    await t.q(`DELETE FROM premium_subscriptions`).catch(() => {});
  });

  it('lunas → satu baris antrean; webhook diulang (event sama & event baru) tidak menambah; job kirim tepat satu email + lampiran PDF', async () => {
    const { order, inv } = await premium();
    expect(await rows()).toHaveLength(0); // belum lunas → belum ada email
    await tx((c) => pay(c, inv, 'evt_same'));
    await tx((c) => pay(c, inv, 'evt_same')); // retry webhook identik
    await tx((c) => pay(c, inv)); // event lain untuk invoice yang sama (pembayaran ganda)
    const q = await rows();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ invoice_id: inv.id, order_id: order.id, product: 'PREMIUM', status: 'PENDING' });
    await runJob();
    await runJob(); // job berikutnya: tidak ada yang tersisa
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'budi@example.com', tag: 'invoice' });
    expect(sent[0].subject).toMatch(/^Invoice INV\/PRM\/\d{6}\/[0-9A-F]{8}/);
    expect(sent[0].attachments).toHaveLength(1);
    expect(sent[0].attachments[0]).toMatchObject({ contentType: 'application/pdf' });
    expect(sent[0].attachments[0].filename).toMatch(/^INV-PRM-\d{6}-[0-9A-F]{8}\.pdf$/);
    expect(sent[0].attachments[0].content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(render).toHaveBeenCalledTimes(1);
    expect((await rows())[0]).toMatchObject({ status: 'SENT', attempts: 1 });
  });

  it('dua worker paralel: tetap satu email (klaim FOR UPDATE SKIP LOCKED)', async () => {
    const { inv } = await premium();
    await tx((c) => pay(c, inv));
    await Promise.all([runJob(), runJob(), runJob()]);
    expect(sent).toHaveLength(1);
    expect((await rows())[0].status).toBe('SENT');
  });

  it('gagal sementara → PENDING dengan backoff lalu terkirim; gagal permanen → FAILED tanpa diulang', async () => {
    const a = await premium();
    await tx((c) => pay(c, a.inv));
    sendFail = new DeliveryError('provider HTTP 503', true);
    await runJob();
    let r = (await rows())[0];
    expect(r).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(new Date(r.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    await runJob(); // belum jatuh tempo → tidak diproses
    expect(render).toHaveBeenCalledTimes(1);
    sendFail = null;
    await t.q(`UPDATE invoice_emails SET next_attempt_at = now()`);
    await runJob();
    expect(sent).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({ status: 'SENT', attempts: 2 });

    const b = await premium();
    await tx((c) => pay(c, b.inv));
    sendFail = new DeliveryError('provider HTTP 422 alamat salah', false);
    await runJob();
    expect((await t.q(`SELECT status FROM invoice_emails WHERE invoice_id=$1`, [b.inv.id]))[0].status).toBe('FAILED');
    sendFail = null;
    await runJob();
    expect(sent).toHaveLength(1); // tidak diulang
  });

  it('pembayar tanpa email / akun ditangguhkan → SKIPPED, tidak ada email', async () => {
    const a = await premium();
    await tx((c) => pay(c, a.inv));
    contactOf.mockResolvedValueOnce({ email: null, display_name: 'X', locale: 'id', suspended: false });
    await runJob();
    expect((await rows())[0]).toMatchObject({ status: 'SKIPPED' });
    const b = await premium();
    await tx((c) => pay(c, b.inv));
    contactOf.mockResolvedValueOnce({ email: 'x@y.id', display_name: 'X', locale: 'id', suspended: true });
    await runJob();
    expect(sent).toHaveLength(0);
  });

  it('bahasa pembayar en → subjek & isi Inggris', async () => {
    const a = await premium();
    await tx((c) => pay(c, a.inv));
    contactOf.mockResolvedValueOnce({ email: 'e@x.id', display_name: 'E', locale: 'en', suspended: false });
    await runJob();
    expect(sent[0].subject).toMatch(/payment received/);
    expect(sent[0].text).toMatch(/Payment received/);
  });

  it('klaim SENDING yang macet dilepas setelah batas waktu', async () => {
    const a = await premium();
    await tx((c) => pay(c, a.inv));
    await t.q(`UPDATE invoice_emails SET status='SENDING', claimed_at = now() - interval '30 minutes'`);
    await runJob();
    expect(sent).toHaveLength(1);
  });

  it('Pro: pesanan lunas diantrikan sekali (produk PRO)', async () => {
    const orgId = uuidv7();
    const payer = uuidv7();
    const inv = (
      await t.q(
        `INSERT INTO invoices (id, purpose, reference_id, amount, escrow_amount, fee_amount, due_at, payer_user_id, description, metadata) VALUES ($1,'SUBSCRIPTION',$2,555000,555000,0, now()+interval '1 day',$3,'Pro', $4) RETURNING *`,
        [uuidv7(), uuidv7(), payer, JSON.stringify({ product: 'rave_pro', org_id: orgId, org_type: 'PROMOTOR', org_name: 'Org Uji' })],
      )
    )[0];
    const oid = uuidv7();
    await t.q(`INSERT INTO pro_orders (id, org_id, kind, plan, cycle, status, subtotal, credit, ppn_pct, ppn, total, invoice_id) VALUES ($1,$2,'NEW','PRO','MONTHLY','PENDING',500000,0,11,55000,555000,$3)`, [oid, orgId, inv.id]);
    await tx((c) => pay(c, inv));
    await tx((c) => pay(c, inv));
    const q = await rows();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ product: 'PRO', order_id: oid });
    await runJob();
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/^Invoice INV\/PRO\//);
  });

  it('unduhan admin tercatat di audit_logs (aktor, nomor, pemilik) sebelum berkas dikirim; pemilik sendiri tidak dicatat', async () => {
    const owner = uuidv7();
    const { order } = await premium(owner);
    // Rute memanggil renderViaBooking langsung (bukan lewat ekspor yang di-mock) → tiru renderer booking di tingkat fetch.
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('%PDF-1.7 route'), { status: 200, headers: { 'content-type': 'application/pdf' } }));
    const admin = await authAs({ sub: uuidv7(), roles: ['admin'], admin_role: 'SUPER_ADMIN' } as any);
    const url = `/v1/admin/premium/orders/${order.id}/invoice.pdf`;
    const res = await t.app.inject({ method: 'GET', url, headers: admin });
    expect(res.statusCode).toBe(200);
    {
      expect(res.headers['content-type']).toBe('application/pdf');
      const a = await t.q(`SELECT * FROM audit_logs WHERE action='invoice.admin_download' AND entity_id=$1`, [order.id]);
      expect(a).toHaveLength(1);
      expect(a[0].data).toMatchObject({ product: 'PREMIUM', owner_type: 'user', owner_id: owner });
      expect(a[0].data.number).toMatch(/^INV\/PRM\//);
    }
    const mine = await t.app.inject({ method: 'GET', url: `/v1/premium/orders/${order.id}/invoice.pdf`, headers: await authAs({ sub: owner }) });
    expect(mine.statusCode).toBe(200);
    expect((await t.q(`SELECT 1 FROM audit_logs WHERE action='invoice.admin_download' AND entity_id=$1`, [order.id])).length).toBe(1);
    vi.unstubAllGlobals();
  });

  it('migrasi kit: indeks audit_logs(entity_id, action) ada', async () => {
    const r = await t.q(`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='audit_logs'`, [t.db.schema]);
    expect(r.map((x) => x.indexdef).join('\n')).toMatch(/\(entity_id, action\)/);
    void migrate;
  });
});
