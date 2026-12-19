// #115 D titik 3: S&K Escrow di pembayaran DP/pelunasan booking (POST /v1/finance/invoices/:id/checkout), Postgres ASLI.
// Invoice fan (tiket/Premium) tidak digerbang. Tanpa versi → 422 & tidak ada persetujuan/efek; dengan versi → sesi bayar + catatan append-only.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { invalidateIntegration, setIntegrationLoader, settings, uuidv7 } from '@rave/service-kit';
import { authAs, pgTestHarness } from '@rave/service-kit/testing';
import { createInvoice } from './escrow.js';
import { routes } from './routes.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const V = 'E1.0';

describe.skipIf(!PG_URL)('finance: S&K Escrow di checkout invoice booking (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  const PU = uuidv7();
  const PORG = uuidv7();
  const FAN = uuidv7();
  const promotor = { sub: PU, orgs: [{ id: PORG, type: 'PROMOTOR' as const, role: 'OWNER' as const }] };
  const checkout = async (u: { sub: string; orgs?: any[] }, id: string, body: Record<string, unknown> = {}) =>
    t.app.inject({ method: 'POST', url: `/v1/finance/invoices/${id}/checkout`, headers: { ...(await authAs(u as any)), 'user-agent': 'vitest-ua' }, payload: body });
  const accepts = async (id: string) => (await t.q(`SELECT * FROM audit_logs WHERE action='escrow_terms.accept' AND entity_id=$1 ORDER BY id`, [id])) as any[];
  const invoice = (purpose: 'BOOKING_DP' | 'BOOKING_SETTLEMENT' | 'TICKET_ORDER', amount = 5_000_000, payer = PU, org: string | null = PORG, dependsOn: string | null = null) =>
    t.db.tx((c) =>
      createInvoice(c, { purpose, referenceId: uuidv7(), escrowAmount: amount, payerUserId: payer, payerOrgId: org, description: `uji ${purpose}`, dueAt: new Date(Date.now() + 86_400_000), dependsOn }),
    ) as Promise<any>;

  const prevProvider = process.env.PAYMENT_PROVIDER;
  beforeAll(async () => {
    // Jangan pernah memanggil platform/Midtrans sungguhan dari uji (env & service lokal bisa berisi kunci): paksa sandbox tanpa jaringan.
    process.env.PAYMENT_PROVIDER = 'sandbox';
    setIntegrationLoader(async () => null);
    invalidateIntegration();
    t = await pgTestHarness('fesc', new URL('../migrations/', import.meta.url), (a, c) => routes(a, c as any));
  }, 60_000);
  afterAll(async () => {
    if (prevProvider === undefined) delete process.env.PAYMENT_PROVIDER;
    else process.env.PAYMENT_PROVIDER = prevProvider;
    setIntegrationLoader(null);
    invalidateIntegration();
    await t?.close();
  });
  afterEach(() => settings.apply({ 'legal.escrow_terms_version': '', 'legal.escrow_terms_sha256': '', 'legal.terms_version': '' }));

  it('DP booking: tanpa/salah versi → 422 ESCROW_TERMS_REQUIRED tanpa catatan & invoice tetap PENDING; benar → sesi bayar + persetujuan tercatat', async () => {
    const inv = await invoice('BOOKING_DP');
    settings.apply({ 'legal.escrow_terms_version': V });
    const no = await checkout(promotor, inv.id);
    expect(no.statusCode).toBe(422);
    expect(no.json()).toMatchObject({ code: 'ESCROW_TERMS_REQUIRED', escrow_terms_version: V });
    expect((await checkout(promotor, inv.id, { accept_escrow_terms_version: 'lama' })).statusCode).toBe(422);
    expect(await accepts(inv.id)).toHaveLength(0);
    const ok = await checkout(promotor, inv.id, { accept_escrow_terms_version: V });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().provider).toBe('sandbox');
    const rows = await accepts(inv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: PU, entity: 'invoice' });
    expect(rows[0].data).toMatchObject({ version: V, action: 'escrow.pay', role: 'payer_org_member', actor_org_id: PORG, actor_org_role: 'OWNER', payer_org_id: PORG, purpose: 'BOOKING_DP', amount: 5_000_000, user_agent: 'vitest-ua' });
    expect((await t.q(`SELECT status FROM invoices WHERE id=$1`, [inv.id]))[0].status).toBe('PENDING');
    // Checkout ulang oleh pengguna yang sama: tidak menggandakan bukti.
    expect((await checkout(promotor, inv.id, { accept_escrow_terms_version: V })).statusCode).toBe(200);
    expect(await accepts(inv.id)).toHaveLength(1);
  });

  it('bukti memuat org & peran pembayar sebenarnya + hash naskah (anggota ADMIN org pembayar)', async () => {
    const inv = await invoice('BOOKING_DP');
    const ADM = uuidv7();
    settings.apply({ 'legal.escrow_terms_version': V, 'legal.escrow_terms_sha256': 'cd'.repeat(32) });
    const r = await checkout({ sub: ADM, orgs: [{ id: PORG, type: 'PROMOTOR', role: 'ADMIN' }] }, inv.id, { accept_escrow_terms_version: V });
    expect(r.statusCode).toBe(200);
    const d = (await accepts(inv.id))[0].data;
    expect(d).toMatchObject({ role: 'payer_org_member', actor_org_id: PORG, actor_org_role: 'ADMIN', payer_org_id: PORG, text_sha256: 'cd'.repeat(32) });
  });

  it('pelunasan: gerbang berlaku sama; DP belum lunas → 422 "Bayar DP" TANPA mencatat persetujuan', async () => {
    const dp = await invoice('BOOKING_DP');
    const st = await invoice('BOOKING_SETTLEMENT', 5_000_000, PU, PORG, dp.id);
    settings.apply({ 'legal.escrow_terms_version': V });
    const r = await checkout(promotor, st.id, { accept_escrow_terms_version: V });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).not.toBe('ESCROW_TERMS_REQUIRED');
    expect(await accepts(st.id)).toHaveLength(0);
  });

  it('versi kosong → perilaku lama (sesi bayar tanpa versi, tanpa catatan)', async () => {
    const inv = await invoice('BOOKING_DP');
    const r = await checkout(promotor, inv.id);
    expect(r.statusCode).toBe(200);
    expect(await accepts(inv.id)).toHaveLength(0);
  });

  it('invoice fan (tiket) tidak digerbang S&K apa pun: legal.terms_version & escrow_terms_version terisi, tetap 200', async () => {
    const inv = await invoice('TICKET_ORDER', 150_000, FAN, null);
    settings.apply({ 'legal.escrow_terms_version': V, 'legal.terms_version': '9.9' });
    const r = await checkout({ sub: FAN }, inv.id);
    expect(r.statusCode).toBe(200);
    expect(await accepts(inv.id)).toHaveLength(0);
  });

  it('konkurensi: dua checkout bersamaan dengan versi → keduanya aman (idempoten), persetujuan tercatat sekali, invoice & ledger tak berubah', async () => {
    const inv = await invoice('BOOKING_DP');
    settings.apply({ 'legal.escrow_terms_version': V });
    const body = { accept_escrow_terms_version: V };
    const [a, b] = await Promise.all([checkout(promotor, inv.id, body), checkout(promotor, inv.id, body)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(await accepts(inv.id)).toHaveLength(1); // sekali per (invoice, pengguna, versi, aksi) walau paralel
    expect((await t.q(`SELECT status FROM invoices WHERE id=$1`, [inv.id]))[0].status).toBe('PENDING');
    expect(Number((await t.q(`SELECT count(*) n FROM ledger_transactions`))[0].n)).toBe(0); // checkout tidak menggerakkan uang
  });
});
