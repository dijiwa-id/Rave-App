// Dasbor Super Admin (#120): agregat ticketing terhadap Postgres ASLI.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { insightRoutes } from './insights.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('insights — ticketing (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('insticket', new URL('../migrations/', import.meta.url), (a, c) => insightRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE events CASCADE`));

  async function event(city: string, status: string, startsInDays: number, tickets: { n: number; ago: string; status?: string }[]) {
    const [e] = await t.q(
      `INSERT INTO events (id, slug, org_id, title, city, venue_name, starts_at, ends_at, status, created_by)
       VALUES (gen_random_uuid(), 's-' || md5(random()::text), gen_random_uuid(), 'Acara', $1::text, 'Venue', now() + $2::int * interval '1 day', now() + $2::int * interval '1 day' + interval '3 hours', $3::text, gen_random_uuid()) RETURNING id`,
      [city, startsInDays, status],
    );
    const [tt] = await t.q(`INSERT INTO ticket_types (id, event_id, name, price, quota) VALUES (gen_random_uuid(), $1, 'Reg', 100000, 1000) RETURNING id`, [e.id]);
    for (const g of tickets) {
      const [o] = await t.q(
        `INSERT INTO orders (id, event_id, user_id, holder_name, status, total, reserved_until, paid_at, created_at)
         VALUES (gen_random_uuid(), $1, gen_random_uuid(), 'Pemegang Rahasia', 'PAID', $2::bigint, now(), now() - $3::interval, now() - $3::interval) RETURNING id`,
        [e.id, g.n * 100_000, g.ago],
      );
      await t.q(
        `INSERT INTO tickets (id, order_id, event_id, ticket_type_id, user_id, holder_name, secret, status, created_at)
         SELECT gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'Pemegang Rahasia', 'x', $5::text, now() - $4::interval FROM generate_series(1, $6::int)`,
        [o.id, e.id, tt.id, g.ago, g.status ?? 'VALID', g.n],
      );
    }
    return e.id as string;
  }

  it('ringkasan: tiket (tanpa refund), GMV kotor, acara mendatang; rentang membatasi', async () => {
    const refundedEvent = await event('Bandung', 'PUBLISHED', 5, [{ n: 3, ago: '2 days' }, { n: 2, ago: '60 days' }, { n: 4, ago: '1 day', status: 'REFUNDED' }]);
    await t.q(`UPDATE orders SET status = 'REFUNDED' WHERE event_id = $1 AND total = 400000`, [refundedEvent]); // order yang direfund tetap masuk GMV kotor
    await event('Jakarta', 'PUBLISHED', -2, [{ n: 1, ago: '1 day' }]); // sudah lewat
    await event('Medan', 'DRAFT', 9, []);
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s.tickets_sold.in_range).toBe(3 + 1);
    expect(s.gmv_gross.in_range).toBe(300_000 + 400_000 + 100_000); // order PAID + REFUNDED (kotor sejati; refund dikurangkan platform dari finance)
    expect(s.events).toEqual({ upcoming: 1, published: 2 });
    expect(s.tickets_sold.series).toHaveLength(30);
    expect((await t.get('/internal/insights/summary?range=90d')).tickets_sold.in_range).toBe(3 + 2 + 1);
    expect(JSON.stringify(s)).not.toMatch(/Rahasia/);
  });

  it('demografi: kota acara & heat_events (kota berkoordinat saja), draft tidak dihitung', async () => {
    await event('Bandung', 'PUBLISHED', 5, [{ n: 3, ago: '2 days' }]);
    await event('kota bandung', 'COMPLETED', -9, [{ n: 2, ago: '9 days' }]);
    await event('Kota Fiktif', 'PUBLISHED', 3, [{ n: 5, ago: '1 day' }]);
    await event('Medan', 'DRAFT', 9, [{ n: 9, ago: '1 day' }]);
    const d = await t.get('/internal/insights/demographics');
    expect(d.event_cities.find((c: any) => c.key === 'Bandung' || c.key === 'kota bandung')).toMatchObject({ events: 1 });
    expect(d.event_cities.map((c: any) => c.key.toLowerCase())).not.toContain('medan');
    expect(d.heat_events).toEqual([{ lat: -6.91, lng: 107.61, weight: 5, label: expect.stringMatching(/bandung/i) }]);
  });

  it('analitik: konversi order & tiket per kota', async () => {
    const id = await event('Surabaya', 'PUBLISHED', 5, [{ n: 2, ago: '1 day' }]);
    await t.q(`INSERT INTO orders (id, event_id, user_id, holder_name, status, total, reserved_until) VALUES (gen_random_uuid(), $1, gen_random_uuid(), 'x', 'EXPIRED', 1, now())`, [id]);
    const a = await t.get('/internal/insights/analytics?range=7d');
    expect(a.orders).toEqual({ created: 2, paid: 1, rate: 50 });
    expect(a.tickets_by_city).toEqual([{ key: 'Surabaya', tickets: null, below_k: true }]); // 2 < k → disembunyikan
    for (let i = 0; i < 10; i++) await event('Medan', 'PUBLISHED', 4, [{ n: 1, ago: '1 day' }]);
    const a2 = await t.get('/internal/insights/analytics?range=7d');
    expect(a2.tickets_by_city.find((c: any) => c.key === 'Medan')).toEqual({ key: 'Medan', tickets: 10 });
  });
});
