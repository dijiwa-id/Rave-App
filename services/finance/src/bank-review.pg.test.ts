// #10 kriteria 3 — keputusan tinjauan rekening (Postgres ASLI; berjalan bila RAVE_PG_TEST_URL diisi).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Db } from '@rave/service-kit';
import { completePayout } from './jobs.js';
import { accountVersion, decideBankAccount, upsertBankAccount } from './bank-review.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const U = '0190a000-0000-7000-8000-00000000c001';
const ADMIN = '0190a000-0000-7000-8000-00000000d001';
const ORG = '0190a000-0000-7000-8000-00000000e001';

describe.skipIf(!PG_URL)('finance: tinjauan rekening (Postgres asli)', () => {
  const schema = `br_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  const tx = async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const o = await fn(c);
      await c.query('COMMIT');
      return o;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    const db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      tx: (fn: (c: pg.PoolClient) => Promise<unknown>) => tx(fn),
    } as unknown as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    for (const [party, hash] of [[U, 'h1'], [ORG, 'h2']]) {
      await pool.query(`INSERT INTO bank_accounts (party_id, bank, number_masked, number_hash, holder, review_status, review_reason) VALUES ($1,'BCA','****1234',$2,'Andi','needs_review','name_mismatch')`, [party, hash]);
      await pool.query(`INSERT INTO payouts (id, party_id, amount, bank_snapshot, requested_by, bank_hash, bank_review) VALUES (gen_random_uuid(),$1,100000,'{}',$1,$2,'needs_review')`, [party, accountVersion('BCA', hash, 'Andi')]);
    }
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const currentVersion = async (partyId: string) => {
    const r = (await pool.query(`SELECT bank, number_hash, holder FROM bank_accounts WHERE party_id=$1`, [partyId])).rows[0];
    return accountVersion(r.bank, r.number_hash, r.holder);
  };
  const decide = async (partyId: string, decision: 'approve' | 'reject', actorId = ADMIN, actorOrgIds: string[] = [], version?: string) =>
    tx(async (c) => decideBankAccount(c, { partyId, decision, note: 'ok sesuai bukti', version: version ?? (await currentVersion(partyId)), actorId, actorOrgIds }));

  it('admin tidak boleh memutus rekening miliknya sendiri / org-nya (403), status tidak berubah', async () => {
    await expect(decide(U, 'approve', U)).rejects.toMatchObject({ status: 403 });
    await expect(decide(ORG, 'approve', ADMIN, [ORG])).rejects.toMatchObject({ status: 403 });
    expect((await pool.query(`SELECT review_status FROM bank_accounts WHERE party_id=$1`, [U])).rows[0].review_status).toBe('needs_review');
  });

  it('dua admin bersamaan: tepat satu menang, yang lain 409; payout tertahan ikut dibuka; audit tercatat', async () => {
    const res = await Promise.allSettled([decide(U, 'approve'), decide(U, 'approve', '0190a000-0000-7000-8000-00000000d002')]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rej = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rej.reason).toMatchObject({ status: 409 });
    expect((await pool.query(`SELECT review_status, reviewed_by FROM bank_accounts WHERE party_id=$1`, [U])).rows[0].review_status).toBe('approved');
    expect((await pool.query(`SELECT bank_review FROM payouts WHERE party_id=$1`, [U])).rows[0].bank_review).toBe('approved');
    const a = await pool.query(`SELECT action, actor_id FROM audit_logs WHERE entity='bank_account' AND entity_id=$1`, [U]);
    expect(a.rows).toHaveLength(1);
    expect(a.rows[0].action).toBe('bank_account.review_approved');
  });

  it('tolak → rejected, payout tertahan tetap tertahan; keputusan ulang 409', async () => {
    const r = await decide(ORG, 'reject');
    expect(r.review_status).toBe('rejected');
    expect((await pool.query(`SELECT bank_review FROM payouts WHERE party_id=$1`, [ORG])).rows[0].bank_review).toBe('rejected');
    await expect(decide(ORG, 'approve')).rejects.toMatchObject({ status: 409 });
  });

  describe('TOCTOU keputusan admin & pengikatan payout ke versi rekening', () => {
    const X = '0190a000-0000-7000-8000-00000000a101';
    const base = { partyId: X, bank: 'BCA', hash: 'hx1', masked: '****1111', numberEnc: null, isOrg: false, actorId: X, kycName: 'Budi Santoso' };
    const reg = (o: Partial<Parameters<typeof upsertBankAccount>[1]>) => tx((c) => upsertBankAccount(c, { ...base, holder: 'Andi Wijaya', ...o }));
    const payoutFor = async (version: string) =>
      (await pool.query(`INSERT INTO payouts (id, party_id, amount, bank_snapshot, requested_by, bank_hash, bank_review) VALUES (gen_random_uuid(),$1,70000,'{}',$1,$2,'needs_review') RETURNING id`, [X, version])).rows[0].id as string;

    it('admin melihat versi lama, pemilik mengganti nomor → approve 409, status & payout tidak berubah', async () => {
      await reg({});
      const seen = await currentVersion(X);
      const pid = await payoutFor(seen);
      await reg({ hash: 'hx2', masked: '****2222', holder: 'Rekening Penampung' }); // pemilik ganti rekening setelah admin melihat
      await expect(decide(X, 'approve', ADMIN, [], seen)).rejects.toMatchObject({ status: 409 });
      expect((await pool.query(`SELECT review_status FROM bank_accounts WHERE party_id=$1`, [X])).rows[0].review_status).toBe('needs_review');
      expect((await pool.query(`SELECT bank_review FROM payouts WHERE id=$1`, [pid])).rows[0].bank_review).toBe('needs_review');
    });
    it('hanya holder diganti (nomor sama) juga mengubah versi → 409', async () => {
      await reg({ hash: 'hx3', masked: '****3333', holder: 'Andi A' });
      const seen = await currentVersion(X);
      await reg({ hash: 'hx3', masked: '****3333', holder: 'Andi B' });
      await expect(decide(X, 'reject', ADMIN, [], seen)).rejects.toMatchObject({ status: 409 });
    });
    it('versi benar → disetujui; payout dengan versi lain (bank/nomor/holder berbeda) tetap tertahan', async () => {
      const cur = await currentVersion(X);
      const same = await payoutFor(cur);
      const other = await payoutFor(accountVersion('BCA', 'hx-lama', 'Andi A'));
      const r = await decide(X, 'approve', ADMIN, [], cur);
      expect(r.review_status).toBe('approved');
      expect((await pool.query(`SELECT bank_review FROM payouts WHERE id=$1`, [same])).rows[0].bank_review).toBe('approved');
      expect((await pool.query(`SELECT bank_review FROM payouts WHERE id=$1`, [other])).rows[0].bank_review).toBe('needs_review');
    });
  });

  describe('upsertBankAccount & payout tertahan', () => {
    const P = '0190a000-0000-7000-8000-00000000f001';
    const base = { partyId: P, bank: 'BCA', hash: 'hx', masked: '****9999', numberEnc: null, isOrg: false, actorId: P };
    const reg = (o: Partial<Parameters<typeof upsertBankAccount>[1]>) => tx((c) => upsertBankAccount(c, { ...base, holder: 'Budi Santoso', kycName: 'BUDI SANTOSO', ...o }));
    const status = async () => (await pool.query(`SELECT review_status, review_reason FROM bank_accounts WHERE party_id=$1`, [P])).rows[0];

    it('cocok (gelar/urutan) → matched; masa tunggu tidak dimulai pada pendaftaran pertama', async () => {
      const r = await reg({ holder: 'Bpk. Santoso Budi, S.E.' });
      expect(r.reviewStatus).toBe('matched');
      expect(r.changedAt).toBeNull();
    });
    it('nama pemilik diubah jadi tidak cocok → needs_review (nomor sama, tanpa masa tunggu) + audit', async () => {
      const r = await reg({ holder: 'Andi Wijaya' });
      expect(r.reviewStatus).toBe('needs_review');
      expect(r.changedAt).toBeNull();
      expect(await status()).toEqual({ review_status: 'needs_review', review_reason: 'name_mismatch' });
      const a = await pool.query(`SELECT data FROM audit_logs WHERE entity='party' AND entity_id=$1 ORDER BY id`, [P]);
      expect(a.rows.map((x) => x.data.review_status)).toEqual(['matched', 'needs_review']);
    });
    it('kirim ulang data yang sama tidak mengubah status & tidak menambah audit (idempoten)', async () => {
      await reg({ holder: 'Andi Wijaya' });
      expect((await status()).review_status).toBe('needs_review');
      expect((await pool.query(`SELECT count(*)::int n FROM audit_logs WHERE entity='party' AND entity_id=$1`, [P])).rows[0].n).toBe(2);
    });
    it('rekening ditolak lalu nama diperbaiki → dievaluasi ulang menjadi matched', async () => {
      await decide(P, 'reject');
      expect((await status()).review_status).toBe('rejected');
      expect((await reg({ holder: 'Andi Wijaya' })).reviewStatus).toBe('rejected'); // tidak berubah → tetap ditolak
      expect((await reg({ holder: 'budi santoso' })).reviewStatus).toBe('matched');
    });
    it('penggantian nomor memulai masa tunggu dan mengulang pencocokan', async () => {
      const r = await reg({ hash: 'hy', masked: '****0000', holder: 'Budi Santoso' });
      expect(r.reviewStatus).toBe('matched');
      expect(r.changedAt).toBeInstanceOf(Date);
    });
    it('org → selalu needs_review (organization); nama KYC tak terbaca → needs_review', async () => {
      const O = '0190a000-0000-7000-8000-00000000f002';
      const o = await tx((c) => upsertBankAccount(c, { ...base, partyId: O, isOrg: true, holder: 'PT Contoh', kycName: null }));
      expect(o.reviewStatus).toBe('needs_review');
      expect((await pool.query(`SELECT review_reason FROM bank_accounts WHERE party_id=$1`, [O])).rows[0].review_reason).toBe('organization');
      const K = '0190a000-0000-7000-8000-00000000f003';
      const k = await tx((c) => upsertBankAccount(c, { ...base, partyId: K, holder: 'Budi', kycName: null }));
      expect(k.reviewStatus).toBe('needs_review');
    });
    it('rekening legacy tidak diblokir dan tetap legacy bila data tidak berubah', async () => {
      const L = '0190a000-0000-7000-8000-00000000f004';
      await pool.query(`INSERT INTO bank_accounts (party_id, bank, number_masked, number_hash, holder, review_status) VALUES ($1,'BCA','****1','hl','Siapa Saja','legacy')`, [L]);
      const r = await tx((c) => upsertBankAccount(c, { ...base, partyId: L, hash: 'hl', holder: 'Siapa Saja', kycName: 'Lain Sekali' }));
      expect(r.reviewStatus).toBe('legacy');
    });
    it('payout ke rekening needs_review/rejected tidak bisa diselesaikan (completePayout guard DB); approved bisa', async () => {
      const mk = async (review: string) => {
        const id = (await pool.query(`INSERT INTO payouts (id, party_id, amount, bank_snapshot, requested_by, bank_review) VALUES (gen_random_uuid(),$1,50000,'{"bank":"BCA","number":"****1"}',$1,$2) RETURNING id`, [P, review])).rows[0].id;
        return { id, amount: 50000, bank_snapshot: { bank: 'BCA', number: '****1' }, party_id: P };
      };
      for (const rv of ['needs_review', 'rejected']) {
        const p = await mk(rv);
        expect(await tx((c) => completePayout(c, p, { transferRef: 'ref-1', by: null }))).toBe(false);
        expect((await pool.query(`SELECT status FROM payouts WHERE id=$1`, [p.id])).rows[0].status).toBe('REQUESTED');
      }
      const ok = await mk('approved');
      expect(await tx((c) => completePayout(c, ok, { transferRef: 'ref-2', by: null }))).toBe(true);
    });
  });
});
