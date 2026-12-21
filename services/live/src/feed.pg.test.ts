// Sumber feed live (Postgres ASLI, RAVE_PG_TEST_URL): publik saja, yang mengudara disematkan, selesai terbatas jendela hari.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settings, uuidv7 } from '@rave/service-kit';
import { asService, authAs, pgTestHarness } from '@rave/service-kit/testing';
import { feedRoutes } from './feed.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('live: sumber feed (Postgres asli)', () => {
  let h: Awaited<ReturnType<typeof pgTestHarness>>;
  const ids: Record<string, string> = {};
  let n = 0;
  const st = async (key: string, o: { status: string; access?: string; demo?: boolean; endedAgo?: string }) => {
    const id = (ids[key] = uuidv7());
    const ticket = o.access === 'TICKET';
    await h.q(
      `INSERT INTO streams (id, org_id, org_name, org_type, title, status, access, event_id, is_demo, stream_key_hash, key_hint, started_at, ended_at)
       VALUES ($1,$2,'Org A','ARTIST',$3,$4,$5,$6,$7,$8,'abcd', now() - interval '1 hour', CASE WHEN $4 = 'ENDED' THEN now() - $9::interval END)`,
      [id, uuidv7(), `Siaran ${key}`, o.status, o.access ?? 'PUBLIC', ticket ? uuidv7() : null, !!o.demo, `hash-${++n}-${id}`, o.endedAgo ?? '1 day'],
    );
  };
  beforeAll(async () => {
    h = await pgTestHarness('fd_live', new URL('../migrations/', import.meta.url), (a, ctx) => feedRoutes(a, ctx as any));
    await st('on', { status: 'LIVE' });
    await st('interrupted', { status: 'INTERRUPTED' });
    await st('ticketLive', { status: 'LIVE', access: 'TICKET' });
    await st('scheduled', { status: 'SCHEDULED' });
    await st('ended1', { status: 'ENDED', endedAgo: '1 day' });
    await st('ended2', { status: 'ENDED', endedAgo: '2 days' });
    await st('old', { status: 'ENDED', endedAgo: '30 days' });
    await st('endedTicket', { status: 'ENDED', access: 'TICKET' });
    await st('endedDemo', { status: 'ENDED', demo: true });
  }, 60_000);
  afterAll(() => h?.close());
  const get = async (path: string, headers?: Record<string, string>) => h.app.inject({ method: 'GET', url: path, headers: headers ?? (await asService()) });

  it('pinned: hanya LIVE/INTERRUPTED publik, is_live true', async () => {
    const { data } = (await get('/internal/feed/pinned')).json();
    expect(data.map((d: any) => d.target.id).sort()).toEqual([ids.on, ids.interrupted].sort());
    expect(data[0]).toMatchObject({ kind: 'live', pinned: true, meta: { is_live: true, viewers: 0 }, target: { type: 'stream' } });
  });
  it('selesai: publik non-demo dalam 7 hari, terbaru dulu', async () => {
    const { data } = (await get('/internal/feed')).json();
    expect(data.map((d: any) => d.target.id)).toEqual([ids.ended1, ids.ended2]);
    expect(data[0].meta.is_live).toBe(false);
  });
  it('feed.live_recent_days = 0 → tidak ada siaran selesai; 60 → termasuk yang lama', async () => {
    settings.apply({ 'feed.live_recent_days': 0 });
    expect((await get('/internal/feed')).json().data).toHaveLength(0);
    settings.apply({ 'feed.live_recent_days': 60 });
    expect((await get('/internal/feed')).json().data.map((d: any) => d.target.id)).toEqual([ids.ended1, ids.ended2, ids.old]);
    settings.apply({ 'feed.live_recent_days': 7 });
  });
  it('akses: 401 tanpa token, 403 pengguna biasa, 400 query rusak', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/internal/feed/pinned' })).statusCode).toBe(401);
    expect((await get('/internal/feed', await authAs({ sub: uuidv7() }))).statusCode).toBe(403);
    expect((await get('/internal/feed?limit=abc')).statusCode).toBe(400);
  });
});
