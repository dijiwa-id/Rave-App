// Dasbor Super Admin (#120): agregator platform (cache, partial/timeout, single-flight, entitas publik) + otorisasi rute.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSIGHTS_CACHE_TTL_MS, INSIGHTS_K_MIN, INSIGHTS_NEGATIVE_TTL_MS } from '@rave/domain/insights';
import { asService, fakeDb, authAs, testApp } from '@rave/service-kit/testing';
import { createInsights, insightRoutes, type InsightFetcher } from './insights.js';

const SUMMARY: Record<string, unknown> = {
  iam: { users: { total: 100, new_in_range: 7, by_role: {}, signups: [] }, active: { dau: 5, wau: 20, mau: 50, series: [], series_days: 30 }, premium: { active: 3, by_type: {} }, pro_orgs_active: 1, queues: { kyc_pending: 2 } },
  playback: { listeners_mau: 40, streams: { in_range: 900, series: [] } },
  finance: { currency: 'IDR', subscription_revenue_net: 1_000_000, premium_net: 400_000, pro_net: 600_000, subscription_billed_gross: 1_110_000, revenue_series: [], active: { premium: 4, pro: 2 }, invoices_paid: {}, platform_fees: 0, ticket: { refunds: 700_000, refunds_count: 3, service_fee_gross: 250_000, service_fee_refunded: 10_000, service_fee: 240_000 } },
  ticketing: { tickets_sold: { in_range: 12, series: [] }, gmv_gross: { in_range: 5_000_000 }, events: { upcoming: 3, published: 4 } },
  catalog: { artists: 9, tracks_live: 30, releases_new_in_range: 2, queues: { releases_in_review: 1 } },
  booking: { bookings: { created_in_range: 1, active: 2, settled: 3 }, booking_contracted_value_snapshot: 0, queues: { disputes_open: 1, disputes_escalated: 0 } },
};
const okFetcher = (calls: string[] = []): InsightFetcher => async (svc, path) => {
  calls.push(`${svc}${path}`);
  if (path.startsWith('/internal/insights/summary')) return SUMMARY[svc];
  throw new Error('tak terduga ' + path);
};

describe('agregator insights', () => {
  it('semua service sehat → KPI datar terisi, partial kosong', async () => {
    const r = await createInsights({ fetcher: okFetcher() }).summary('30d');
    expect(r.partial).toEqual([]);
    expect(r.kpis).toMatchObject({ users_total: 100, dau: 5, mau: 50, listeners_mau: 40, subscription_revenue_net: 1_000_000, ticket_gmv_gross: 5_000_000, kyc_pending: 2, disputes_open: 1 });
    expect(r.kpis).toMatchObject({ ticket_refunds: 700_000, ticket_gmv_net: 4_300_000, ticket_service_fee: 240_000 });
    expect(r.definitions.kpis.subscription_revenue_net.note).toMatch(/Neto PPN/);
    expect(r.definitions.common).toMatch(/basis kas/i);
    expect(r.definitions.common).toMatch(/jendela geser/i);
    expect(r.definitions.kpis.ticket_gmv_gross.note).toMatch(/Jangan dijumlahkan/);
    expect(r.definitions.kpis.booking_contracted_value_snapshot.label).toBe('ESTIMATED');
    expect(JSON.stringify(r.booking)).toContain('booking_contracted_value_snapshot');
  });

  it('satu service gagal → bagian null + partial; bagian lain tetap; cache negatif 20 dtk lalu dicoba lagi', async () => {
    let down = true;
    let t = 5_000_000;
    const calls: string[] = [];
    const f: InsightFetcher = async (svc, path) => {
      calls.push(svc);
      if (svc === 'finance' && down) throw new Error('HTTP 500');
      return okFetcher()(svc, path);
    };
    const ins = createInsights({ fetcher: f, now: () => t });
    const a = await ins.summary('7d');
    expect(a.partial).toEqual(['finance']);
    expect(a.finance).toBeNull();
    expect(a.kpis.subscription_revenue_net).toBeNull();
    expect(a.kpis.ticket_gmv_net).toBeNull(); // net butuh finance
    expect(a.kpis.premium_active).toBe(3); // jatuh kembali ke iam
    expect(a.iam).not.toBeNull();
    down = false;
    const b = await ins.summary('7d');
    expect(b.partial).toEqual(['finance']); // cache negatif: finance tidak dihantam ulang
    expect(calls.filter((c) => c === 'finance')).toHaveLength(1);
    t += INSIGHTS_NEGATIVE_TTL_MS + 1;
    const c = await ins.summary('7d');
    expect(c.partial).toEqual([]);
    expect(c.finance).not.toBeNull();
    expect(calls.filter((c) => c === 'iam')).toHaveLength(1); // iam dari cache positif
  });

  it('timeout: service menggantung tidak menahan respons melebihi batas', async () => {
    const f: InsightFetcher = (svc, path) => (svc === 'booking' ? new Promise(() => {}) : okFetcher()(svc, path));
    const t0 = Date.now();
    const r = await createInsights({ fetcher: f, timeoutMs: 50 }).summary('30d');
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.partial).toEqual(['booking']);
    expect(r.booking).toBeNull();
  });

  it('cache 10 menit per (bagian, rentang); kedaluwarsa → ambil ulang; rentang berbeda → kunci berbeda', async () => {
    let t = 1_000_000;
    const calls: string[] = [];
    const ins = createInsights({ fetcher: okFetcher(calls), now: () => t });
    await ins.summary('30d');
    expect(calls).toHaveLength(6);
    await ins.summary('30d');
    expect(calls).toHaveLength(6); // dari cache
    await ins.summary('7d');
    expect(calls).toHaveLength(12);
    t += INSIGHTS_CACHE_TTL_MS - 1;
    await ins.summary('30d');
    expect(calls).toHaveLength(12);
    t += 2;
    await ins.summary('30d');
    expect(calls).toHaveLength(18);
    expect(ins.size()).toBe(12); // 6 bagian × 2 rentang — terbatas
  });

  it('permintaan bersamaan berbagi satu panggilan (single-flight)', async () => {
    const calls: string[] = [];
    const ins = createInsights({ fetcher: async (s, p) => (await new Promise((r) => setTimeout(r, 20)), okFetcher(calls)(s, p)) });
    await Promise.all([ins.summary('30d'), ins.summary('30d'), ins.summary('30d')]);
    expect(calls).toHaveLength(6);
  });

  it('analitik: hanya entitas publik (id tak dikenal catalog dibuang); genre dari lagu publik; konversi', async () => {
    const T1 = '11111111-1111-4111-8111-111111111111';
    const T2 = '22222222-2222-4222-8222-222222222222';
    const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const f: InsightFetcher = async (svc, path) => {
      if (svc === 'playback') return { top_tracks: [{ track_id: T1, streams: 90 }, { track_id: T2, streams: 80 }], top_artists: [{ artist_id: A1, streams: 120 }, { artist_id: A2, streams: 50 }] };
      if (svc === 'catalog') {
        expect(path).toContain(T1);
        return { tracks: [{ id: T1, title: 'Lagu A', artist_name: 'Band A', genre: 'Indie' }], artists: [{ id: A1, name: 'Band A' }] }; // T2/A2 belum LIVE
      }
      if (svc === 'finance') return { checkout: { TICKET_ORDER: { created: 10, paid: 4, rate: 40 } } };
      return { orders: { created: 10, paid: 4, rate: 40 }, tickets_by_city: [{ key: 'Bandung', tickets: 7 }] };
    };
    const r = await createInsights({ fetcher: f }).analytics('30d');
    expect(r.partial).toEqual([]);
    expect(r.content!.top_tracks).toEqual([{ title: 'Lagu A', artist: 'Band A', genre: 'Indie', streams: 90 }]);
    expect(r.content!.top_artists).toEqual([{ name: 'Band A', streams: 120 }]);
    expect(r.content!.top_genres).toEqual([{ genre: 'Indie', streams: 90 }]);
    expect(r.checkout).toEqual({ TICKET_ORDER: { created: 10, paid: 4, rate: 40 } });
    expect(JSON.stringify(r)).not.toContain(T2);
    expect(JSON.stringify(r)).not.toContain(A2);
  });

  it('analitik: catalog mati → konten null + partial catalog; finance/ticketing tetap', async () => {
    const f: InsightFetcher = async (svc) => {
      if (svc === 'playback') return { top_tracks: [], top_artists: [] };
      if (svc === 'catalog') throw new Error('HTTP 503');
      if (svc === 'finance') return { checkout: {} };
      return { orders: { created: 0, paid: 0, rate: null }, tickets_by_city: [] };
    };
    const r = await createInsights({ fetcher: f }).analytics('90d');
    expect(r.content).toBeNull();
    expect(r.partial).toEqual(['catalog']);
    expect(r.ticketing).not.toBeNull();
  });
});

describe('rute /v1/admin/platform/insights/*', () => {
  afterEach(() => vi.unstubAllGlobals());
  const URLS = ['summary?range=30d', 'demographics', 'analytics?range=30d'].map((u) => `/v1/admin/platform/insights/${u}`);
  const build = async () => {
    const db = fakeDb(() => []);
    const app = await testApp((a) => insightRoutes(a, { db: db.db } as any));
    return { app, db };
  };
  const stubFetch = () =>
    vi.stubGlobal('fetch', async (url: string) => {
      const u = new URL(url);
      
      return new Response(JSON.stringify(u.pathname.includes('demographics') ? { k: INSIGHTS_K_MIN } : {}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

  it('tanpa token 401; pengguna biasa, artis, & admin terdelegasi 403; service 403 (bukan Super Admin)', async () => {
    const { app, db } = await build();
    for (const url of URLS) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url, headers: await authAs({ sub: 'u' }) })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url, headers: await authAs({ sub: 'k', roles: ['admin'], admin_role: 'FINANCE' }) })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url, headers: await authAs({ sub: 'o', roles: ['admin'], admin_role: 'OPS' }) })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url, headers: await asService() })).statusCode).toBe(403);
    }
    expect(db.queries.some((s) => /audit_logs/.test(s))).toBe(false); // ditolak sebelum mencatat/membaca
  });

  it('Super Admin: 200; rentang tak valid 4xx; akses demografi dicatat ke audit log', async () => {
    stubFetch();
    const { app, db } = await build();
    const h = await authAs({ sub: 'sa', roles: ['admin', 'superadmin'], admin_role: 'SUPER_ADMIN' });
    for (const url of URLS) expect((await app.inject({ method: 'GET', url, headers: h })).statusCode, url).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/platform/insights/summary?range=1y', headers: h })).statusCode).toBeGreaterThanOrEqual(400);
    const ok = await app.inject({ method: 'GET', url: URLS[0], headers: h });
    expect(ok.headers['cache-control']).toBe('no-store');
    const denied = await app.inject({ method: 'GET', url: URLS[0] });
    expect(denied.headers['cache-control']).toBe('no-store');
    const audits = db.queries.filter((s) => /INSERT INTO audit_logs/.test(s));
    expect(audits).toHaveLength(1); // hanya demografi (audit tidak berulang untuk summary/analytics)
  });
});
