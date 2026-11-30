// RAVE Premium — masa member di iam terhadap Postgres ASLI (schema acak; hanya bila RAVE_PG_TEST_URL diisi):
// perpanjangan dari max(sekarang, akhir masa), idempotensi per pesanan & paralel, masa coba → bayar, tenggang & akhir,
// Duo mengikuti pemilik, pemberian manual, sidik identitas masa coba.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cycleEnd } from '@rave/domain';
import { migrate, uuidv7, type Client, type Db } from '@rave/service-kit';
import { afterManualMemberChange, applyPremiumEnded, applyPremiumGrace, applyPremiumPaid, identityHashes } from './premium-core.js';
import { premiumProfile, trialState } from './premium.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DAY = 86_400_000;

describe.skipIf(!PG_URL)('RAVE Premium — iam (Postgres asli)', () => {
  const schema = `premi_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  const tx = <T>(fn: (c: Client) => Promise<T>) => db.tx(fn);
  const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
  const events = async (userId?: string) =>
    (await pool.query(`SELECT payload FROM outbox WHERE topic='iam.user.member_changed' ${userId ? `AND key=$1` : ''} ORDER BY id`, userId ? [userId] : [])).rows.map((r) => r.payload);
  const user = async (o: Partial<{ email: string; member_type: string; member_until: Date | null; member_paid_until: Date | null; member_source: string | null }> = {}) => {
    const id = uuidv7();
    await pool.query(
      `INSERT INTO users (id, email, display_name, member_type, member_until, member_paid_until, member_source, premium) VALUES ($1,$2,$3,$4,$5,$6,$7,$4 <> 'FREE')`,
      [id, o.email ?? `${id}@rave.test`, `U ${id.slice(-4)}`, o.member_type ?? 'FREE', o.member_until ?? null, o.member_paid_until ?? null, o.member_source ?? null],
    );
    return id;
  };
  const get = (id: string) => one(`SELECT * FROM users WHERE id=$1`, [id]);
  const paid = (userId: string, o: Partial<{ orderId: string; plan: 'INDIVIDUAL' | 'STUDENT' | 'DUO'; cycle: 'MONTHLY' | 'YEARLY' }> = {}, now?: Date) =>
    tx((c) => applyPremiumPaid(c, { orderId: o.orderId ?? uuidv7(), userId, plan: o.plan ?? 'INDIVIDUAL', cycle: o.cycle ?? 'MONTHLY' }, now));

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema},public` });
    db = {
      pool,
      schema,
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      one: async (sql, params) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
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
    await pool.query(`TRUNCATE outbox`);
  });

  it('pembayaran pertama: FREE → paket dibeli, masa 1 bulan dari sekarang; pesanan sama tidak diterapkan dua kali', async () => {
    const u = await user();
    const orderId = uuidv7();
    const now = new Date();
    expect(await paid(u, { orderId }, now)).toBe('APPLIED');
    expect(await paid(u, { orderId }, now)).toBe('DUPLICATE');
    const r = await get(u);
    expect([r.member_type, r.member_source, r.premium, new Date(r.member_until).getTime(), new Date(r.member_paid_until).getTime()]).toEqual([
      'INDIVIDUAL', 'SUBSCRIPTION', true, cycleEnd(now, 'MONTHLY').getTime(), cycleEnd(now, 'MONTHLY').getTime(),
    ]);
    const ev = await events(u);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ userId: u, memberType: 'INDIVIDUAL', premium: true, reason: 'SUBSCRIPTION', source: 'SUBSCRIPTION', orderId, paidUntil: cycleEnd(now, 'MONTHLY').toISOString() });
  });

  it('perpanjangan saat aktif → dari akhir masa (bukan dari tanggal bayar); member_updated_at tidak bergeser', async () => {
    const until = new Date(Date.now() + 5 * DAY);
    const u = await user({ member_type: 'INDIVIDUAL', member_until: until, member_paid_until: until, member_source: 'SUBSCRIPTION' });
    await pool.query(`UPDATE users SET member_updated_at = now() - interval '20 days' WHERE id=$1`, [u]);
    const before = (await get(u)).member_updated_at;
    await paid(u);
    const r = await get(u);
    expect(new Date(r.member_until).getTime()).toBe(cycleEnd(until, 'MONTHLY').getTime());
    expect(new Date(r.member_updated_at).getTime()).toBe(new Date(before).getTime());
  });

  it('paralel: dua pesanan berbeda untuk pengguna yang sama → keduanya diterapkan berurutan (2 bulan), pesanan sama paralel → sekali', async () => {
    const u = await user();
    const now = new Date();
    const r = await Promise.all([paid(u, {}, now), paid(u, {}, now)]);
    expect(r).toEqual(['APPLIED', 'APPLIED']);
    expect(new Date((await get(u)).member_until).getTime()).toBe(cycleEnd(cycleEnd(now, 'MONTHLY'), 'MONTHLY').getTime());
    const u2 = await user();
    const orderId = uuidv7();
    const r2 = await Promise.all([paid(u2, { orderId }), paid(u2, { orderId }), paid(u2, { orderId })]);
    expect(r2.filter((x) => x === 'APPLIED')).toHaveLength(1);
    expect(await events(u2)).toHaveLength(1);
  });

  it('masa coba → bayar: masa berbayar mulai setelah masa coba berakhir; konversi tercatat', async () => {
    const trialEnd = new Date(Date.now() + 10 * DAY);
    const u = await user({ member_type: 'INDIVIDUAL', member_until: trialEnd, member_source: 'TRIAL' });
    await pool.query(`INSERT INTO premium_trials (user_id, days, ends_at) VALUES ($1, 30, $2)`, [u, trialEnd]);
    await paid(u, { plan: 'DUO', cycle: 'YEARLY' });
    const r = await get(u);
    expect([r.member_type, r.member_source, new Date(r.member_until).getTime()]).toEqual(['DUO', 'SUBSCRIPTION', cycleEnd(trialEnd, 'YEARLY').getTime()]);
    expect((await one(`SELECT converted_at FROM premium_trials WHERE user_id=$1`, [u])).converted_at).not.toBeNull();
  });

  it('tenggang: hanya untuk periode yang sama; bayar saat tenggang → dari sekarang; berakhir → FREE hanya bila masa berbayar habis', async () => {
    const end = new Date(Date.now() - DAY);
    const u = await user({ member_type: 'STUDENT', member_until: end, member_paid_until: end, member_source: 'SUBSCRIPTION' });
    const grace = new Date(end.getTime() + 7 * DAY);
    expect(await tx((c) => applyPremiumGrace(c, { userId: u, periodEnd: new Date(end.getTime() - DAY).toISOString(), graceUntil: grace.toISOString() }))).toBe('SKIP');
    expect(await tx((c) => applyPremiumGrace(c, { userId: u, periodEnd: end.toISOString(), graceUntil: grace.toISOString() }))).toBe('APPLIED');
    let r = await get(u);
    expect([new Date(r.member_until).getTime(), new Date(r.member_paid_until).getTime()]).toEqual([grace.getTime(), end.getTime()]);
    expect((await events(u)).at(-1)).toMatchObject({ reason: 'GRACE', premium: true, memberUntil: grace.toISOString(), paidUntil: end.toISOString() });
    // Berakhir dikirim padahal belum (mis. event terlambat setelah pembayaran) → tidak menurunkan.
    const now = new Date();
    await paid(u, { plan: 'STUDENT' }, now);
    r = await get(u);
    expect(new Date(r.member_until).getTime()).toBe(cycleEnd(now, 'MONTHLY').getTime()); // dari sekarang, bukan dari akhir tenggang
    expect(await tx((c) => applyPremiumEnded(c, { userId: u }))).toBe('SKIP');
    // Masa berbayar habis → FREE.
    const u2 = await user({ member_type: 'INDIVIDUAL', member_until: grace, member_paid_until: end, member_source: 'SUBSCRIPTION' });
    expect(await tx((c) => applyPremiumEnded(c, { userId: u2 }))).toBe('APPLIED');
    r = await get(u2);
    expect([r.member_type, r.member_until, r.member_source, r.premium]).toEqual(['FREE', null, null, false]);
    // Masa dari pemberian manual tidak diturunkan oleh akhir langganan.
    const u3 = await user({ member_type: 'INDIVIDUAL', member_until: end, member_source: 'ADMIN' });
    expect(await tx((c) => applyPremiumEnded(c, { userId: u3 }))).toBe('SKIP');
  });

  it('Premium tanpa batas (pemberian tim RAVE) tidak diubah oleh pembayaran', async () => {
    const u = await user({ member_type: 'INDIVIDUAL', member_until: null, member_source: 'ADMIN' });
    expect(await paid(u)).toBe('UNLIMITED');
    expect((await get(u)).member_until).toBeNull();
  });

  it('Duo: anggota mengikuti masa pemilik; pemilik ganti paket → anggota FREE; perubahan manual anggota → keluar Duo', async () => {
    const now = new Date();
    const owner = await user();
    await paid(owner, { plan: 'DUO' }, now);
    const ow = await get(owner);
    const member = await user({ member_type: 'DUO', member_until: ow.member_until, member_paid_until: ow.member_paid_until, member_source: 'DUO' });
    const linkId = uuidv7();
    await pool.query(`INSERT INTO duo_invites (id, owner_id, email, member_id, status, expires_at, accepted_at) VALUES ($1,$2,$3,$4,'ACCEPTED', now() + interval '14 days', now())`, [linkId, owner, (await get(member)).email, member]);
    // Perpanjangan pemilik → masa anggota ikut.
    await paid(owner, { plan: 'DUO' }, now);
    const ow2 = await get(owner);
    expect(new Date((await get(member)).member_until).getTime()).toBe(new Date(ow2.member_until).getTime());
    expect((await events(member)).at(-1)).toMatchObject({ reason: 'DUO_SYNC', memberType: 'DUO', source: 'DUO' });
    // Satu akun hanya di satu Duo (constraint).
    const owner2 = await user({ member_type: 'DUO', member_until: new Date(Date.now() + DAY), member_source: 'ADMIN' });
    await expect(pool.query(`INSERT INTO duo_invites (id, owner_id, email, member_id, status, expires_at) VALUES ($1,$2,'x@rave.test',$3,'ACCEPTED', now())`, [uuidv7(), owner2, member])).rejects.toMatchObject({ code: '23505' });
    // Pemilik pindah ke Individu (perpanjangan paket terjadwal) → anggota keluar.
    await paid(owner, { plan: 'INDIVIDUAL' }, now);
    const m = await get(member);
    expect([m.member_type, m.member_source]).toEqual(['FREE', null]);
    expect((await one(`SELECT status FROM duo_invites WHERE id=$1`, [linkId])).status).toBe('ENDED');
    expect((await events(member)).at(-1)).toMatchObject({ reason: 'DUO_ENDED', memberType: 'FREE', premium: false });
    // Anggota Duo yang masanya diubah Super Admin → keluar dari Duo, masa admin dipertahankan.
    const o3 = await user();
    await paid(o3, { plan: 'DUO' });
    const m3 = await user({ member_type: 'DUO', member_until: new Date(Date.now() + DAY), member_source: 'DUO' });
    const l3 = uuidv7();
    await pool.query(`INSERT INTO duo_invites (id, owner_id, email, member_id, status, expires_at) VALUES ($1,$2,'y@rave.test',$3,'ACCEPTED', now())`, [l3, o3, m3]);
    await pool.query(`UPDATE users SET member_type='INDIVIDUAL', member_source='ADMIN', member_until=NULL WHERE id=$1`, [m3]);
    await tx((c) => afterManualMemberChange(c, m3));
    expect((await one(`SELECT status FROM duo_invites WHERE id=$1`, [l3])).status).toBe('ENDED');
    expect((await get(m3)).member_type).toBe('INDIVIDUAL');
  });

  it('masa coba sekali: sidik identitas sama untuk email yang sama di akun lain; profil kelayakan', async () => {
    const email = `trial-${Date.now()}@rave.test`;
    const a = await user({ email });
    expect((await trialState(pool as any, await get(a))).available).toBe(true);
    const h = identityHashes({ email });
    expect(h).toHaveLength(1);
    expect(identityHashes({ email: ` ${email.toUpperCase()} ` })).toEqual(h);
    await pool.query(`INSERT INTO premium_trial_identities (identity_hash) VALUES ($1)`, [h[0]]);
    // Akun lama dihapus (email dilepas) lalu daftar ulang dengan email yang sama → tetap tidak tersedia.
    await pool.query(`UPDATE users SET email=NULL, deleted_at=now() WHERE id=$1`, [a]);
    const b = await user({ email });
    const st = await trialState(pool as any, await get(b));
    expect([st.available, st.used, st.reason]).toEqual([false, true, 'Masa coba sudah pernah dipakai']);
    await expect(pool.query(`INSERT INTO premium_trial_identities (identity_hash) VALUES ($1)`, [h[0]])).rejects.toMatchObject({ code: '23505' });
    const p = await premiumProfile(pool as any, b);
    expect(p).toMatchObject({ member_type: 'FREE', active: false, unlimited: false, student: { status: 'NONE', verified: false }, duo: { role: null } });
  });
});
