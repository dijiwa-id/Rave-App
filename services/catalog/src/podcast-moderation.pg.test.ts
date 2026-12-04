// Moderasi podcast (Postgres ASLI, RAVE_PG_TEST_URL): keputusan hanya sah atas versi yang ditinjau, validasi ulang saat disetujui,
// kontrol ganda (bukan konten sendiri), perubahan metadata acara tayang menunggu moderator, dan sampul hanya unggahan sendiri.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db, type ServiceContext } from '@rave/service-kit';
import { authAs, testApp } from '@rave/service-kit/testing';
import { podcastRoutes } from './podcasts.js';

const PG_URL = process.env.RAVE_PG_TEST_URL;

describe.skipIf(!PG_URL)('catalog: moderasi podcast (Postgres asli)', () => {
  const schema = `pm_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let app: Awaited<ReturnType<typeof testApp>>;
  const ORG = uuidv7();
  const CREATOR = uuidv7();
  const MOD = uuidv7();
  const OWNMOD = uuidv7();
  let creator: Record<string, string>;
  let mod: Record<string, string>;
  let ownMod: Record<string, string>;
  let showId = '';
  const EMBED = 'https://youtu.be/dQw4w9WgXcQ';
  const call = async (h: Record<string, string>, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: h, payload: payload as any });
    return { status: r.statusCode, body: r.json() as any };
  };
  const row = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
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
    settings.apply({ 'podcast.require_review': true, 'podcast.creator_enabled': true, 'podcast.embed_enabled': true });
    app = await testApp(async (a) => {
      await podcastRoutes(a, { db, name: 'catalog' } as unknown as ServiceContext);
    });
    const org = { id: ORG, type: 'CREATOR' as const, role: 'OWNER' as const };
    creator = await authAs({ sub: CREATOR, roles: ['fan'], orgs: [org] });
    mod = await authAs({ sub: MOD, roles: ['admin'], admin_role: 'CONTENT_QC' });
    // Moderator yang juga anggota org kreator (mis. admin yang punya akun podcaster sendiri).
    ownMod = await authAs({ sub: OWNMOD, roles: ['admin'], admin_role: 'CONTENT_QC', orgs: [{ ...org, role: 'MEMBER' as const }] });
  }, 60_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  const newEpisode = async (title: string) => {
    const r = await call(creator, 'POST', `/v1/studio/podcasts/${showId}/episodes`, { title, source: 'embed', embed_code: EMBED, publish: true });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('PENDING');
    return r.body as { id: string; updated_at: string };
  };

  it('sampul: URL luar & unggahan milik orang lain ditolak; unggahan sendiri diterima', async () => {
    const ext = await call(creator, 'POST', '/v1/studio/podcasts', { org_id: ORG, title: 'Acara Uji', publisher: 'Penerbit', category: 'Musik', cover_url: 'https://evil.example/x.png' });
    expect(ext.status).toBe(422);
    await pool.query(`INSERT INTO uploads (id, user_id, kind, filename, content_type, size, stored_name, completed_at, purpose) VALUES ($1,$2,'artwork','a.png','image/png',10,'mine.png',now(),'podcast'), ($3,$4,'artwork','b.png','image/png',10,'theirs.png',now(),'podcast')`, [uuidv7(), CREATOR, uuidv7(), uuidv7()]);
    expect((await call(creator, 'POST', '/v1/studio/podcasts', { org_id: ORG, title: 'Acara Uji', publisher: 'Penerbit', category: 'Musik', cover_url: '/v1/catalog/media/theirs.png' })).status).toBe(422);
    const ok = await call(creator, 'POST', '/v1/studio/podcasts', { org_id: ORG, title: 'Acara Uji', publisher: 'Penerbit', category: 'Musik', cover_url: '/v1/catalog/media/mine.png' });
    expect(ok.status).toBe(201);
    showId = ok.body.id;
  });

  it('keputusan atas versi lama ditolak (409); versi terbaru bisa disetujui', async () => {
    const ep = await newEpisode('Ep 1');
    // Kreator mengubah isi setelah moderator membuka antrean.
    await new Promise((r) => setTimeout(r, 15));
    expect((await call(creator, 'PATCH', `/v1/studio/podcasts/${showId}/episodes/${ep.id}`, { title: 'Ep 1 — judul diganti' })).status).toBe(200);
    const stale = await call(mod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve', expected_updated_at: ep.updated_at });
    expect(stale.status).toBe(409);
    expect((await row(`SELECT status FROM episodes WHERE id=$1`, [ep.id])).status).toBe('PENDING');
    const fresh = (await call(mod, 'GET', '/v1/admin/podcasts/episodes?status=PENDING')).body.data.find((x: any) => x.id === ep.id);
    expect(fresh.show.description).toBeDefined(); // moderator melihat metadata acara lengkap
    const ok = await call(mod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve', expected_updated_at: fresh.updated_at });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('PUBLISHED');
  });

  it('kontrol ganda: moderator yang anggota org kreator tidak boleh menyetujui; tolak/sembunyikan tetap boleh', async () => {
    const ep = await newEpisode('Ep 2');
    const self = await call(ownMod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve' });
    expect(self.status).toBe(403);
    const rej = await call(ownMod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'reject', reason: 'tidak layak tayang' });
    expect(rej.status).toBe(200);
  });

  it('disetujui hanya bila masih valid: embed dimatikan → 409; acara disembunyikan → 409', async () => {
    const ep = await newEpisode('Ep 3');
    settings.apply({ 'podcast.embed_enabled': false });
    expect((await call(mod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve' })).status).toBe(409);
    settings.apply({ 'podcast.embed_enabled': true });
    await pool.query(`UPDATE shows SET status='HIDDEN' WHERE id=$1`, [showId]);
    expect((await call(mod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve' })).status).toBe(409);
    await pool.query(`UPDATE shows SET status='ACTIVE' WHERE id=$1`, [showId]);
    expect((await call(mod, 'POST', `/v1/admin/podcasts/episodes/${ep.id}/decision`, { action: 'approve' })).status).toBe(200);
  });

  it('metadata acara yang sudah tayang menunggu moderator: publik tetap versi lama sampai disetujui', async () => {
    const ch = await call(creator, 'PATCH', `/v1/studio/podcasts/${showId}`, { title: 'Judul Baru', explicit: true, description: 'deskripsi baru' });
    expect(ch.status).toBe(200);
    expect(ch.body.title).toBe('Acara Uji');
    expect(ch.body.pending_changes).toEqual({ title: 'Judul Baru', explicit: true, description: 'deskripsi baru' });
    // Mengembalikan nilai ke versi tayang → tidak ada perubahan tertunda untuk field itu.
    const back = await call(creator, 'PATCH', `/v1/studio/podcasts/${showId}`, { description: (await row(`SELECT description FROM shows WHERE id=$1`, [showId])).description });
    expect(Object.keys(back.body.pending_changes).sort()).toEqual(['explicit', 'title']);
    // Moderator melihat antreannya.
    const list = await call(mod, 'GET', '/v1/admin/podcasts/shows?pending=1');
    expect(list.body.data.map((s: any) => s.id)).toEqual([showId]);
    const pendingAt = list.body.data[0].pending_at;
    // Moderator yang anggota org sendiri tidak boleh menyetujui; tolak tanpa alasan → 400.
    expect((await call(ownMod, 'POST', `/v1/admin/podcasts/shows/${showId}/changes`, { action: 'approve' })).status).toBe(403);
    expect((await call(mod, 'POST', `/v1/admin/podcasts/shows/${showId}/changes`, { action: 'reject' })).status).toBe(400);
    const rej = await call(mod, 'POST', `/v1/admin/podcasts/shows/${showId}/changes`, { action: 'reject', reason: 'judul menyesatkan', expected_pending_at: pendingAt });
    expect(rej.body.pending_changes).toBeNull();
    expect(rej.body.pending_note).toBe('judul menyesatkan');
    expect(rej.body.title).toBe('Acara Uji');
    // Ajukan lagi lalu setujui → diterapkan.
    await call(creator, 'PATCH', `/v1/studio/podcasts/${showId}`, { title: 'Judul Disetujui' });
    const appr = await call(mod, 'POST', `/v1/admin/podcasts/shows/${showId}/changes`, { action: 'approve' });
    expect(appr.status).toBe(200);
    expect(appr.body).toMatchObject({ title: 'Judul Disetujui', pending_changes: null });
    expect((await call(mod, 'POST', `/v1/admin/podcasts/shows/${showId}/changes`, { action: 'approve' })).status).toBe(404); // tidak ada lagi
  });

  it('tinjauan dimatikan → perubahan acara langsung berlaku (perilaku lama)', async () => {
    settings.apply({ 'podcast.require_review': false });
    const r = await call(creator, 'PATCH', `/v1/studio/podcasts/${showId}`, { title: 'Langsung Tayang' });
    expect(r.body).toMatchObject({ title: 'Langsung Tayang', pending_changes: null });
    settings.apply({ 'podcast.require_review': true });
  });
});
