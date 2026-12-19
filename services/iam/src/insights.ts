import type { FastifyInstance } from 'fastify';
import { INSIGHT_RANGES, INSIGHTS_K_MIN, fillDays, fillRate, hideSmallRecord, insightQueries, nullIfSmall, rangeDays, suppressGroup, type DemoCell, type IamDemographics, type IamSummary } from '@rave/domain/insights';
import { canonicalCity, cityCoords, cityLabel, provinceCodeForCity, provinceName } from '@rave/domain/geo-id';
import { requireServiceOnly, z, type Db, type Job, type ServiceContext } from '@rave/service-kit';

const Q = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });
const MEMBER_ACTIVE = `member_type <> 'FREE' AND (member_until IS NULL OR member_until > now())`;
const WIB = `AT TIME ZONE 'Asia/Jakarta'`;
const AGE_BUCKETS = ['<18', '18-24', '25-34', '35-44', '45-54', '55+'] as const;

export const ageBucket = (age: number): (typeof AGE_BUCKETS)[number] =>
  age < 18 ? '<18' : age < 25 ? '18-24' : age < 35 ? '25-34' : age < 45 ? '35-44' : age < 55 ? '45-54' : '55+';

const cellsOf = (rows: { key: string | null; n: number }[]): DemoCell[] => rows.map((r) => ({ key: r.key ?? 'unknown', count: Number(r.n) }));
/** Dimensi atribut-orang: sel < k + komplemen disuppresi (lihat suppressGroup). */
function group(cells: DemoCell[]) {
  const g = suppressGroup(cells.map((c) => ({ key: c.key, count: c.count as number })));
  return { cells: g.kept, other: g.other };
}

/**
 * Agregat untuk dasbor Super Admin (#120) — HANYA token service (platform). Hanya hitungan; tanpa id/email/nama/telepon.
 * Kueri baca-saja dengan statement_timeout 5 dtk.
 */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const only = { preHandler: requireServiceOnly(db, 'iam:/internal/insights') };

  app.get('/internal/insights/summary', only, async (req): Promise<IamSummary> => {
    const { range } = Q.parse(req.query ?? {});
    const days = rangeDays(range);
    return insightQueries(db, async (q) => {
      const [u] = await q(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= now() - make_interval(days => $1))::int AS new_in_range,
                count(*) FILTER (WHERE ${MEMBER_ACTIVE})::int AS premium
           FROM users WHERE deleted_at IS NULL`,
        [days],
      );
      const byType = await q(`SELECT member_type AS key, count(*)::int AS n FROM users WHERE deleted_at IS NULL AND ${MEMBER_ACTIVE} GROUP BY 1`);
      const roles = await q(
        `SELECT lower(o.type) AS key, count(DISTINCT m.user_id)::int AS n FROM memberships m
           JOIN orgs o ON o.id = m.org_id JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL GROUP BY 1`,
      );
      const [r2] = await q(
        `SELECT count(*) FILTER (WHERE admin_role IS NOT NULL)::int AS admin,
                count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id))::int AS listener
           FROM users WHERE deleted_at IS NULL`,
      );
      const signups = await q(
        `SELECT to_char((created_at ${WIB})::date, 'YYYY-MM-DD') AS date, count(*)::int AS value FROM users
          WHERE deleted_at IS NULL AND created_at >= now() - make_interval(days => $1) GROUP BY 1`,
        [days],
      );
      // Aktif = pengguna dengan refresh token baru (login/rotasi) dalam 1/7/30 hari. Dihitung lewat indeks (user_id, created_at):
      // satu probe per pengguna, bukan DISTINCT atas ±1 jt baris token (1,45 dtk → ±70 ms pada 5 rb pengguna × 37 hari).
      const [act] = await q(
        `SELECT count(*) FILTER (WHERE l.last_at >= now() - interval '1 day')::int AS dau,
                count(*) FILTER (WHERE l.last_at >= now() - interval '7 days')::int AS wau,
                count(*) FILTER (WHERE l.last_at >= now() - interval '30 days')::int AS mau
           FROM users u CROSS JOIN LATERAL (SELECT max(r.created_at) AS last_at FROM refresh_tokens r WHERE r.user_id = u.id) l
          WHERE u.deleted_at IS NULL`,
      );
      // Deret harian dari rangkuman `daily_active` (job `daily-active`); dimulai dari hari pertama yang tercatat — tanpa angka nol palsu.
      const rows = await q(
        `SELECT to_char(day, 'YYYY-MM-DD') AS date, users AS value FROM daily_active WHERE day >= (now() AT TIME ZONE 'Asia/Jakarta')::date - ($1::int - 1) ORDER BY day`,
        [days],
      );
      const filled = fillDays(rows, days);
      const first = rows.length ? filled.findIndex((p) => p.date === rows[0].date) : filled.length;
      const dauSeries = filled.slice(Math.max(0, first));
      const [o] = await q(`SELECT count(*)::int AS n FROM orgs WHERE pro_plan IS NOT NULL AND (pro_until IS NULL OR pro_until > now())`);
      const [kyc] = await q(`SELECT count(*)::int AS n FROM kyc_submissions WHERE status = 'PENDING'`);
      // Hitungan per peran/jenis yang kecil (0 < x < k) → null ("< k"); total tetap tampil.
      const by_role = hideSmallRecord({ ...Object.fromEntries(roles.map((r) => [r.key, r.n])), admin: r2.admin, listener_only: r2.listener }).values;
      return {
        users: { total: u.total, new_in_range: u.new_in_range, by_role, signups: fillDays(signups, days) },
        active: { dau: act.dau, wau: act.wau, mau: act.mau, series: dauSeries, series_days: dauSeries.length },
        premium: { active: u.premium, by_type: hideSmallRecord(Object.fromEntries(byType.map((r) => [r.key, r.n]))).values },
        pro_orgs_active: o.n,
        queues: { kyc_pending: kyc.n },
      };
    });
  });

  app.get('/internal/insights/demographics', only, async (): Promise<IamDemographics> => {
    return insightQueries(db, async (q) => {
      const [t] = await q(`SELECT count(*)::int AS total, count(birth_date)::int AS with_age, count(*) FILTER (WHERE gender IS NOT NULL)::int AS with_gender FROM users WHERE deleted_at IS NULL`);
      // Kota dikelompokkan di SQL (teks bebas dinormalisasi lower/trim); pemetaan provinsi di aplikasi lewat kamus.
      const cityRows = await q(
        `SELECT lower(btrim(city)) AS key, count(*)::int AS n FROM users WHERE deleted_at IS NULL AND city IS NOT NULL AND btrim(city) <> '' GROUP BY 1 ORDER BY n DESC LIMIT 5000`,
      );
      // Kunci kota = nama KANONIK kamus (geo-id.ts); teks bebas pengguna tidak pernah dipakai sebagai kunci/diteruskan.
      let unknown = t.total - cityRows.reduce((a, r) => a + r.n, 0);
      const prov = new Map<string, number>();
      const cityMap = new Map<string, number>();
      for (const r of cityRows) {
        const code = provinceCodeForCity(r.key);
        if (!code) {
          unknown += r.n;
          continue;
        }
        prov.set(code, (prov.get(code) ?? 0) + r.n);
        const ck = canonicalCity(r.key);
        if (ck) cityMap.set(ck, (cityMap.get(ck) ?? 0) + r.n);
      }
      // Kota dikenal tetapi tanpa titik/kanonik (hanya nama provinsi) → hanya masuk hitungan provinsi.
      const provG = suppressGroup([...prov].map(([code, count]) => ({ code, name: provinceName(code) ?? code, count })), unknown);
      const cityG = suppressGroup([...cityMap].map(([key, count]) => ({ key, label: cityLabel(key), count })), 0);
      // Heatmap: titik pusat kota dari sel kota yang terlihat (≥ k) — koordinat statis kamus, bukan lokasi pengguna.
      const heat = cityG.kept.flatMap((c) => {
        const xy = cityCoords(c.key);
        return xy ? [{ lat: xy[0], lng: xy[1], weight: c.count, label: c.label }] : [];
      });

      const ageRows = await q(
        `SELECT date_part('year', age(birth_date))::int AS age, count(*)::int AS n FROM users WHERE deleted_at IS NULL AND birth_date IS NOT NULL AND birth_date <= current_date GROUP BY 1`,
      );
      const ageMap = new Map<string, number>();
      for (const r of ageRows) ageMap.set(ageBucket(r.age), (ageMap.get(ageBucket(r.age)) ?? 0) + r.n);
      const ageCells = AGE_BUCKETS.filter((b) => ageMap.has(b)).map((b) => ({ key: b, count: ageMap.get(b)! }));
      const genderRows = await q(`SELECT gender AS key, count(*)::int AS n FROM users WHERE deleted_at IS NULL AND gender IS NOT NULL GROUP BY 1`);
      const localeRows = await q(`SELECT coalesce(locale, 'unset') AS key, count(*)::int AS n FROM users WHERE deleted_at IS NULL GROUP BY 1`);
      const signupRows = await q(
        `SELECT first.provider AS key, count(*)::int AS n FROM (
           SELECT DISTINCT ON (i.user_id) i.provider FROM identities i JOIN users u ON u.id = i.user_id AND u.deleted_at IS NULL
            ORDER BY i.user_id, i.created_at, (i.provider = 'email'), i.provider) first GROUP BY 1`,
      );
      const orgRows = await q(`SELECT lower(type) AS key, count(*)::int AS n FROM orgs GROUP BY 1 ORDER BY n DESC`);
      const ot = hideSmallRecord(Object.fromEntries(orgRows.map((r) => [r.key, Number(r.n)])));
      const orgTypes = orgRows.map((r) => ({ key: r.key as string, count: ot.values[r.key] ?? null, ...(ot.hidden.includes(r.key) ? { below_k: true as const } : {}) }));
      return {
        k: INSIGHTS_K_MIN,
        users_total: t.total,
        provinces: provG.kept,
        provinces_other: provG.other,
        unknown: provG.unknown,
        cities: cityG.kept,
        cities_other: cityG.other,
        age: { fill_rate: fillRate(t.with_age, t.total), ...group(ageCells) },
        gender: { fill_rate: fillRate(t.with_gender, t.total), ...group(cellsOf(genderRows)) },
        locale: group(cellsOf(localeRows)),
        signup_method: group(cellsOf(signupRows)),
        // Jenis org: hitungan kecil → null ("< k"); kunci dari CHECK DB (bukan teks bebas).
        org_types: orgTypes,
        heat,
      };
    });
  });
}

/**
 * Memperbarui rangkuman pengguna aktif 3 hari WIB terakhir (idempoten — aman dijalankan beberapa replika/berulang; 3 hari menambal
 * job yang sempat mati). Memakai indeks BRIN `refresh_tokens_created_brin` sehingga hanya memindai blok terbaru.
 */
export async function refreshDailyActive(db: Db) {
  await db.query(
    `INSERT INTO daily_active (day, users)
     SELECT (created_at AT TIME ZONE 'Asia/Jakarta')::date AS d, count(DISTINCT user_id)::int
       FROM refresh_tokens
      WHERE created_at >= (((now() AT TIME ZONE 'Asia/Jakarta')::date - 2)::timestamp AT TIME ZONE 'Asia/Jakarta')
      GROUP BY 1
     ON CONFLICT (day) DO UPDATE SET users = EXCLUDED.users, computed_at = now()`,
  );
}
export const dailyActiveJob: Job = { name: 'daily-active', everyMs: 30 * 60_000, run: async ({ db }) => refreshDailyActive(db) };
