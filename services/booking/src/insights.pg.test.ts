// Dasbor Super Admin (#120): agregat booking terhadap Postgres ASLI (tanpa nama pihak).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTestHarness } from '@rave/service-kit/testing';
import { insightRoutes } from './insights.js';

describe.skipIf(!process.env.RAVE_PG_TEST_URL)('insights — booking (Postgres asli)', () => {
  let t: Awaited<ReturnType<typeof pgTestHarness>>;
  beforeAll(async () => {
    t = await pgTestHarness('insbook', new URL('../migrations/', import.meta.url), (a, c) => insightRoutes(a, c as any));
  }, 60_000);
  afterAll(() => t?.close());
  beforeEach(() => t.q(`TRUNCATE artists CASCADE`));

  it('ringkasan: booking dibuat/aktif/selesai, nilai kontrak, antrean dispute', async () => {
    const [a] = await t.q(`INSERT INTO artists (id, name, slug) VALUES (gen_random_uuid(), 'Rahasia', 'r') RETURNING id`);
    const mk = async (status: string, fee: number | null, ago = '1 day') =>
      (
        await t.q(
          `INSERT INTO bookings (id, artist_id, promotor_org_id, promotor_user_id, status, event_name, event_date, start_time, duration_min, city, venue, capacity, category, format, budget, agreed_fee, created_at)
           VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), $2::text, 'Acara Rahasia', current_date, '20:00', 60, 'Bandung', 'V', 100, 'c', 'f', 1000, $3::bigint, now() - $4::interval) RETURNING id`,
          [a.id, status, fee, ago],
        )
      )[0].id as string;
    await mk('DRAFT', null);
    await mk('REQUESTED', null);
    await mk('BOOKED', 5_000_000);
    const settled = await mk('SETTLED', 2_000_000, '60 days');
    await mk('DECLINED', null);
    const d = await mk('BOOKED_AND_SECURED', 1_000_000);
    await t.q(`INSERT INTO disputes (id, booking_id, by_party, author_id, reason, status, escalated_at) VALUES (gen_random_uuid(), $1, 'promotor', 'x', 'r', 'OPEN', now())`, [d]);
    void settled;
    const s = await t.get('/internal/insights/summary?range=30d');
    expect(s.bookings).toEqual({ created_in_range: 4, active: 3, settled: 1 });
    expect(s.booking_contracted_value_snapshot).toBe(8_000_000);
    expect(s.queues).toEqual({ disputes_open: 1, disputes_escalated: 1 });
    expect(JSON.stringify(s)).not.toMatch(/Rahasia/);
  });
});
