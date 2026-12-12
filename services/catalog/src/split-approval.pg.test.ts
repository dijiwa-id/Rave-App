// #25: undangan & persetujuan split sebelum QC (Postgres ASLI, RAVE_PG_TEST_URL).
// PUT splits = diff (pihak tak berubah tetap disetujui & tak diundang ulang), kirim ulang undangan dengan jeda, QC terkunci sampai semua setuju.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('catalog: persetujuan split & QC (Postgres asli)', () => {
  const schema = `sp_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const ARTIST = uuidv7();
  const OWNER = uuidv7();
  const OWNER_EMAIL = 'artis@rave.test';
  let owner: Record<string, string>;
  let stranger: Record<string, string>;
  let qc: Record<string, string>;
  const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;

  async function newRelease(status = 'DRAFT') {
    const rel = uuidv7();
    const trk = uuidv7();
    await q(`INSERT INTO releases (id, artist_id, title, type, status, release_date) VALUES ($1,$2,'Rilis Uji','SINGLE',$3,'2020-01-01')`, [rel, ARTIST, status]);
    await q(`INSERT INTO tracks (id, release_id, artist_id, title) VALUES ($1,$2,$3,'Lagu Uji')`, [trk, rel, ARTIST]);
    return { rel, trk };
  }
  const put = (trk: string, master: any[], publishing: any[], headers = owner) =>
    app.inject({ method: 'PUT', url: `/v1/studio/tracks/${trk}/splits`, headers, payload: { master, publishing } as any });
  const invites = async () => (await q(`SELECT key, payload FROM outbox WHERE topic = 'catalog.split.invited' ORDER BY occurred_at`)) as { key: string; payload: any }[];
  const me = (pct: number) => ({ party_name: 'Band Uji', pct });
  const label = (email: string, pct: number, name = 'Label Uji') => ({ party_name: name, email, pct });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool, schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
        catch (e) { await c.query('ROLLBACK'); throw e; }
        finally { c.release(); }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    await q(`INSERT INTO artists (id, name, slug) VALUES ($1,'Band Uji','band-uji-sp')`, [ARTIST]);
    const { studioRoutes } = await import('./studio.js');
    const { publicRoutes } = await import('./routes.js');
    const { adminRoutes } = await import('./admin.js');
    app = await testApp(async (a) => {
      const ctx = { db, name: 'catalog' } as unknown as ServiceContext;
      await publicRoutes(a, ctx);
      await studioRoutes(a, ctx);
      await adminRoutes(a, ctx);
    });
    owner = await authAs({ sub: OWNER, email: OWNER_EMAIL, name: 'Artis Uji', roles: ['artist'], orgs: [{ id: uuidv7(), type: 'ARTIST', role: 'OWNER', artistId: ARTIST }] });
    stranger = await authAs({ sub: uuidv7(), email: 'lain@rave.test', roles: ['artist'], orgs: [] });
    // Bukan superadmin → tidak kena jalan pintas dev; hanya izin qc.review.
    qc = await authAs({ sub: uuidv7(), email: 'qc@rave.test', roles: ['admin'], admin_role: 'CONTENT_QC' } as any);
    settings.apply({ 'catalog.qc_require_split_approval': true });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it('undangan hanya untuk pihak berundangan email selain pengubah; pihak tanpa email otomatis disetujui', async () => {
    const { trk } = await newRelease();
    const r = await put(trk, [label('label@rave.test', 40), me(60)], [me(100)]);
    expect(r.statusCode).toBe(200);
    const inv = await invites();
    expect(inv).toHaveLength(1);
    expect(inv[0].payload).toMatchObject({ email: 'label@rave.test', type: 'MASTER', pct: 40, trackId: trk });
    const rows = await q(`SELECT email, approved_at, invited_at FROM rights_shares WHERE track_id=$1 ORDER BY type, pct`, [trk]);
    expect(rows.find((x) => x.email === 'label@rave.test')).toMatchObject({ approved_at: null });
    expect(rows.find((x) => x.email === 'label@rave.test').invited_at).not.toBeNull();
    expect(rows.filter((x) => !x.email).every((x) => x.approved_at)).toBe(true);
    expect((r.json() as any).fully_approved).toBe(false);
  });

  it('PUT ulang tanpa perubahan: persetujuan tetap, tidak ada undangan baru; ubah satu pihak: hanya dia dicabut & diundang ulang', async () => {
    await q(`DELETE FROM outbox`);
    const { trk } = await newRelease();
    await put(trk, [label('a@rave.test', 30, 'Pihak A'), label('b@rave.test', 30, 'Pihak B'), me(40)], [me(100)]);
    await q(`UPDATE rights_shares SET approved_at = now() WHERE track_id=$1 AND email IN ('a@rave.test','b@rave.test')`, [trk]);
    await q(`DELETE FROM outbox`);

    const same = await put(trk, [label('a@rave.test', 30, 'Pihak A'), label('b@rave.test', 30, 'Pihak B'), me(40)], [me(100)]);
    expect(same.statusCode).toBe(200);
    expect(await invites()).toHaveLength(0);
    expect((same.json() as any).fully_approved).toBe(true);

    // B naik 30→35 (artis 35): A tak tersentuh, B dicabut persetujuannya & diundang ulang.
    const changed = await put(trk, [label('a@rave.test', 30, 'Pihak A'), label('b@rave.test', 35, 'Pihak B'), me(35)], [me(100)]);
    expect(changed.statusCode).toBe(200);
    const inv = await invites();
    expect(inv.map((x) => x.payload.email)).toEqual(['b@rave.test']);
    const a = (await q(`SELECT approved_at FROM rights_shares WHERE track_id=$1 AND email='a@rave.test'`, [trk]))[0];
    const b = (await q(`SELECT approved_at, pct::float AS pct FROM rights_shares WHERE track_id=$1 AND email='b@rave.test'`, [trk]))[0];
    expect(a.approved_at).not.toBeNull();
    expect(b.approved_at).toBeNull();
    expect(b.pct).toBe(35);

    // Pihak dihapus → barisnya hilang.
    await put(trk, [label('a@rave.test', 30, 'Pihak A'), me(70)], [me(100)]);
    expect(await q(`SELECT 1 FROM rights_shares WHERE track_id=$1 AND email='b@rave.test'`, [trk])).toHaveLength(0);
  });

  it('kirim ulang undangan: hanya pengelola artis, hanya yang belum setuju, ada jeda 10 menit', async () => {
    await q(`DELETE FROM outbox`);
    const { trk } = await newRelease();
    await put(trk, [label('x@rave.test', 50), me(50)], [me(100)]);
    const sp = (await q(`SELECT id FROM rights_shares WHERE track_id=$1 AND email='x@rave.test'`, [trk]))[0].id as string;
    const url = `/v1/studio/splits/${sp}/resend`;

    expect((await app.inject({ method: 'POST', url, headers: stranger, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: {} })).statusCode).toBe(409); // baru dikirim
    await q(`UPDATE rights_shares SET invited_at = now() - interval '11 minutes' WHERE id=$1`, [sp]);
    await q(`DELETE FROM outbox`);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: {} })).statusCode).toBe(200);
    expect(await invites()).toHaveLength(1);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: {} })).statusCode).toBe(409); // jeda lagi

    await q(`UPDATE rights_shares SET approved_at = now() WHERE id=$1`, [sp]);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: {} })).statusCode).toBe(409); // sudah setuju
  });

  it('QC terkunci sampai semua pihak setuju; setelah setuju rilis tayang', async () => {
    const { rel, trk } = await newRelease();
    await put(trk, [label('z@rave.test', 20), me(80)], [me(100)]);
    await q(`UPDATE releases SET status='IN_REVIEW' WHERE id=$1`, [rel]);
    // Setelah diajukan, split tak bisa diubah artis (hanya lewat dukungan) — persetujuan pihak tetap bisa.
    expect((await put(trk, [me(100)], [me(100)])).statusCode).toBe(409);
    const decide = () => app.inject({ method: 'POST', url: `/v1/admin/qc/releases/${rel}/decision`, headers: qc, payload: { approve: true } as any });

    const blocked = await decide();
    expect(blocked.statusCode).toBe(409);
    expect(String((blocked.json() as any).detail ?? (blocked.json() as any).message ?? '')).toContain('belum menyetujui');
    expect((await q(`SELECT status FROM releases WHERE id=$1`, [rel]))[0].status).toBe('IN_REVIEW');

    // Pihak yang diundang menyetujui (login dengan email undangan).
    const sp = (await q(`SELECT id FROM rights_shares WHERE track_id=$1 AND email='z@rave.test'`, [trk]))[0].id as string;
    const invitee = await authAs({ sub: uuidv7(), email: 'z@rave.test', roles: ['fan'], orgs: [] });
    expect((await app.inject({ method: 'POST', url: `/v1/studio/splits/${sp}/approve`, headers: invitee, payload: {} })).statusCode).toBe(200);

    const ok = await decide();
    expect(ok.statusCode).toBe(200);
    expect((await q(`SELECT status FROM releases WHERE id=$1`, [rel]))[0].status).toBe('LIVE');
  });

  it('bawaan registri: QC tidak terkunci persetujuan split (mati, fase awal)', async () => {
    const { SETTINGS } = await import('@rave/domain');
    const def = SETTINGS.find((x) => x.key === 'catalog.qc_require_split_approval');
    expect(def).toBeDefined();
    expect(def!.default).toBe(false);
  });
});
