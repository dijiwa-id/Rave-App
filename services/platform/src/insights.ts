import type { FastifyInstance } from 'fastify';
import {
  INSIGHT_RANGES,
  INSIGHTS_CACHE_TTL_MS,
  INSIGHTS_NEGATIVE_TTL_MS,
  INSIGHTS_FETCH_TIMEOUT_MS,
  INSIGHTS_K_MIN,
  type CatalogEntities,
  type FinanceAnalytics,
  type FinanceSummary,
  type IamDemographics,
  type IamSummary,
  type InsightRange,
  type PlaybackAnalytics,
  type PlaybackSummary,
  type TicketingAnalytics,
  type TicketingDemographics,
  type TicketingSummary,
  type BookingSummary,
  type CatalogSummary,
} from '@rave/domain/insights';
import { audit, requireSuperAdmin, serviceHeaders, serviceUrl, z, type ServiceContext } from '@rave/service-kit';

/** Mengambil JSON dari endpoint internal service lain. Diinjeksi agar timeout/partial/cache dapat diuji tanpa jaringan. */
export type InsightFetcher = (service: string, path: string) => Promise<unknown>;

export class InsightError extends Error {
  constructor(
    readonly service: string,
    message: string,
  ) {
    super(message);
  }
}

export const realFetcher: InsightFetcher = async (service, path) => {
  const r = await fetch(serviceUrl(service as any) + path, { headers: await serviceHeaders('platform'), signal: AbortSignal.timeout(INSIGHTS_FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

/**
 * Definisi KPI uang & pengguna aktif — dikirim di respons agar UI/ekspor tidak salah tafsir.
 * Semua uang: IDR utuh, basis KAS (saat dibayar/diselesaikan; bukan MRR/pendapatan diakui), jendela GESER N hari (bukan bulan
 * kalender), belum dikurangi biaya Midtrans/diskon. `label`: ACTUAL = dari catatan transaksi; ESTIMATED = perkiraan.
 */
export const DEFINITIONS = {
  currency: 'IDR',
  common: 'Basis kas pada saat dibayar; jendela geser N hari (7/30/90) dari sekarang, bukan bulan kalender; tidak dikurangi biaya Midtrans atau diskon; bukan MRR/pendapatan diakui.',
  kpis: {
    subscription_revenue_net: { label: 'ACTUAL', formula: 'Σ premium_orders.dpp + Σ (pro_orders.total − ppn), status PAID, paid_at dalam rentang', note: 'Neto PPN; sama dengan laporan Premium & Pro. Pesanan komplimen Pro (total 0) bernilai 0.' },
    ticket_gmv_gross: { label: 'ACTUAL', formula: 'Σ orders.total berstatus PAID atau REFUNDED dengan paid_at dalam rentang', note: 'Kotor sejati (belum dikurangi refund). Jangan dijumlahkan dengan finance.invoices_paid.TICKET_ORDER — itu angka yang sama dari sisi invoice.' },
    ticket_refunds: { label: 'ACTUAL', formula: 'Σ finance.refunds.amount purpose TICKET_ORDER, status COMPLETED, completed_at dalam rentang', note: 'Berdasarkan tanggal refund selesai; dapat merujuk order yang dibayar sebelum rentang.' },
    ticket_gmv_net: { label: 'ACTUAL', formula: 'ticket_gmv_gross − ticket_refunds', note: 'Angka utama GMV tiket; null bila ticketing atau finance tidak tersedia.' },
    ticket_service_fee: { label: 'ACTUAL', formula: 'Σ invoices.fee_amount TICKET_ORDER PAID dalam rentang − Σ refunds.fee_amount COMPLETED dalam rentang', note: 'Pendapatan RAVE dari biaya layanan tiket (kas, neto refund fee).' },
    booking_contracted_value_snapshot: { label: 'ESTIMATED', formula: 'Σ bookings.agreed_fee pada status terkunci (BOOKED … SETTLED)', note: 'Snapshot saat ini — BUKAN per rentang dan BUKAN uang masuk; uang masuk booking ada di finance.invoices_paid.' },
    dau_wau_mau: { label: 'ACTUAL', formula: 'pengguna unik dengan refresh token baru dalam 1/7/30 hari', note: 'Retensi token 37 hari; deret harian dari daily_active.' },
    listeners_mau: { label: 'ACTUAL', formula: 'pengguna unik dengan qualified stream (bukan mencurigakan) 30 hari' },
  },
} as const;

interface Entry {
  value: unknown;
  at: number;
}
type Log = { warn: (o: object, m: string) => void };

/**
 * Fan-out paralel ke `/internal/insights/*` dengan cache dalam proses per (bagian, rentang).
 * - Gagal/timeout satu service → bagian itu `null` + nama service masuk `partial`; bagian lain tetap tampil. Bagian yang gagal di-cache negatif 20 dtk (INSIGHTS_NEGATIVE_TTL_MS) agar service yang sedang mati tidak dihantam ulang.
 * - Permintaan bersamaan untuk kunci yang sama berbagi satu panggilan (single-flight) → dasbor yang dibuka banyak tab tak melipatgandakan kueri.
 * - Jumlah kunci terbatas (bagian × 3 rentang) sehingga memori tak tumbuh.
 */
export function createInsights(deps: { fetcher: InsightFetcher; ttlMs?: number; negativeTtlMs?: number; timeoutMs?: number; now?: () => number; log?: Log }) {
  const ttl = deps.ttlMs ?? INSIGHTS_CACHE_TTL_MS;
  const negTtl = deps.negativeTtlMs ?? INSIGHTS_NEGATIVE_TTL_MS;
  const failures = new Map<string, { at: number; service: string }>();
  const timeoutMs = deps.timeoutMs ?? INSIGHTS_FETCH_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Entry>>();

  const withTimeout = <T>(service: string, p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new InsightError(service, 'timeout')), timeoutMs);
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e instanceof InsightError ? e : new InsightError(service, String(e?.message ?? e)))),
      );
    });

  /** Satu bagian: `load` dijalankan hanya bila cache kosong/kedaluwarsa. Mengembalikan null bila gagal. */
  async function section<T>(key: string, service: string, load: () => Promise<T>): Promise<{ value: T | null; at: number | null; failed: string | null }> {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return { value: hit.value as T, at: hit.at, failed: null };
    // Cache negatif singkat: service yang sedang gagal tidak dihantam ulang tiap muat dasbor (tiap percobaan menunggu timeout 3 dtk).
    const bad = failures.get(key);
    if (bad && now() - bad.at < negTtl) return { value: null, at: null, failed: bad.service };
    let p = inflight.get(key);
    if (!p) {
      p = withTimeout(service, load())
        .then((value) => {
          const e = { value, at: now() };
          cache.set(key, e);
          failures.delete(key);
          return e;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    try {
      const e = await p;
      return { value: e.value as T, at: e.at, failed: null };
    } catch (e: any) {
      const svc = e instanceof InsightError ? e.service : service;
      failures.set(key, { at: now(), service: svc });
      deps.log?.warn({ service: svc, key, err: String(e?.message ?? e) }, 'insights: bagian gagal — dikembalikan sebagian');
      return { value: null, at: null, failed: svc };
    }
  }

  const get = <T>(service: string, path: string) => () => deps.fetcher(service, path) as Promise<T>;
  const meta = (parts: { at: number | null; failed: string | null }[]) => {
    const ats = parts.map((p) => p.at).filter((x): x is number => x !== null);
    return {
      generated_at: new Date(ats.length ? Math.min(...ats) : now()).toISOString(),
      partial: [...new Set(parts.map((p) => p.failed).filter((x): x is string => !!x))].sort(),
    };
  };

  async function summary(range: InsightRange) {
    const q = `?range=${range}`;
    const s = <T>(svc: string) => section<T>(`summary:${svc}:${range}`, svc, get<T>(svc, `/internal/insights/summary${q}`));
    const [iam, playback, finance, ticketing, catalog, booking] = await Promise.all([
      s<IamSummary>('iam'), s<PlaybackSummary>('playback'), s<FinanceSummary>('finance'), s<TicketingSummary>('ticketing'), s<CatalogSummary>('catalog'), s<BookingSummary>('booking'),
    ]);
    const [I, P, F, T, C, B] = [iam.value, playback.value, finance.value, ticketing.value, catalog.value, booking.value];
    return {
      range,
      ...meta([iam, playback, finance, ticketing, catalog, booking]),
      definitions: DEFINITIONS,
      kpis: {
        users_total: I?.users?.total ?? null,
        users_new: I?.users?.new_in_range ?? null,
        dau: I?.active?.dau ?? null,
        wau: I?.active?.wau ?? null,
        mau: I?.active?.mau ?? null,
        listeners_mau: P?.listeners_mau ?? null,
        streams: P?.streams?.in_range ?? null,
        premium_active: F?.active?.premium ?? I?.premium?.active ?? null,
        pro_active: F?.active?.pro ?? I?.pro_orgs_active ?? null,
        subscription_revenue_net: F?.subscription_revenue_net ?? null,
        ticket_gmv_gross: T?.gmv_gross?.in_range ?? null,
        ticket_refunds: F?.ticket?.refunds ?? null,
        ticket_gmv_net: T?.gmv_gross && F?.ticket ? T.gmv_gross.in_range - F.ticket.refunds : null,
        ticket_service_fee: F?.ticket?.service_fee ?? null,
        tickets_sold: T?.tickets_sold?.in_range ?? null,
        events_upcoming: T?.events?.upcoming ?? null,
        releases_new: C?.releases_new_in_range ?? null,
        kyc_pending: I?.queues?.kyc_pending ?? null,
        releases_in_review: C?.queues?.releases_in_review ?? null,
        disputes_open: B?.queues?.disputes_open ?? null,
      },
      iam: I,
      playback: P,
      finance: F,
      ticketing: T,
      catalog: C,
      booking: B,
    };
  }

  async function demographics() {
    const [iam, ticketing] = await Promise.all([
      section<IamDemographics>('demographics:iam', 'iam', get('iam', '/internal/insights/demographics')),
      section<TicketingDemographics>('demographics:ticketing', 'ticketing', get('ticketing', '/internal/insights/demographics')),
    ]);
    return { k: INSIGHTS_K_MIN, ...meta([iam, ticketing]), iam: iam.value, ticketing: ticketing.value };
  }

  async function analytics(range: InsightRange) {
    const q = `?range=${range}`;
    // Konten: playback memberi id + jumlah stream; catalog memetakan ke nama/genre HANYA untuk entitas publik.
    const content = await section(`analytics:content:${range}`, 'playback', async () => {
      const pb = (await withTimeout('playback', get<PlaybackAnalytics>('playback', `/internal/insights/analytics${q}`)())) as PlaybackAnalytics;
      const ids = `?tracks=${pb.top_tracks.map((t) => t.track_id).join(',')}&artists=${pb.top_artists.map((a) => a.artist_id).join(',')}`;
      const ent = (await withTimeout('catalog', get<CatalogEntities>('catalog', `/internal/insights/entities${ids}`)())) as CatalogEntities;
      const tracks = new Map(ent.tracks.map((t) => [t.id, t]));
      const artists = new Map(ent.artists.map((a) => [a.id, a]));
      const genres = new Map<string, number>();
      const top_tracks: { title: string; artist: string; genre: string | null; streams: number }[] = [];
      for (const t of pb.top_tracks) {
        const e = tracks.get(t.track_id);
        if (!e) continue; // bukan entitas publik → tidak ditampilkan
        top_tracks.push({ title: e.title, artist: e.artist_name, genre: e.genre, streams: t.streams });
        if (e.genre) genres.set(e.genre, (genres.get(e.genre) ?? 0) + t.streams);
      }
      return {
        top_tracks: top_tracks.slice(0, 10),
        top_artists: pb.top_artists.flatMap((a) => (artists.get(a.artist_id) ? [{ name: artists.get(a.artist_id)!.name, streams: a.streams }] : [])),
        top_genres: [...genres].map(([genre, streams]) => ({ genre, streams })).sort((a, b) => b.streams - a.streams).slice(0, 10),
        genre_basis: `top_${pb.top_tracks.length}_tracks`,
      };
    });
    const [checkout, ticketing] = await Promise.all([
      section<FinanceAnalytics>(`analytics:finance:${range}`, 'finance', get('finance', `/internal/insights/analytics${q}`)),
      section<TicketingAnalytics>(`analytics:ticketing:${range}`, 'ticketing', get('ticketing', `/internal/insights/analytics${q}`)),
    ]);
    return { range, ...meta([content, checkout, ticketing]), content: content.value, checkout: checkout.value?.checkout ?? null, ticketing: ticketing.value };
  }

  return { summary, demographics, analytics, clear: () => (cache.clear(), failures.clear()), size: () => cache.size };
}

const RangeQ = z.object({ range: z.enum(INSIGHT_RANGES).default('30d') });

/** `GET /v1/admin/platform/insights/{summary,demographics,analytics}` — khusus Super Admin (peran admin terdelegasi → 403). */
export async function insightRoutes(app: FastifyInstance, { db }: ServiceContext) {
  const ins = createInsights({ fetcher: realFetcher, log: app.log });
  app.register(async (a) => {
    a.addHook('preHandler', requireSuperAdmin);
    // Data bisnis/pengguna: tidak boleh disimpan cache browser/proxy (cache server-side sudah ada di createInsights).
    a.addHook('onSend', async (_req, reply) => {
      reply.header('cache-control', 'no-store');
    });
    a.get('/v1/admin/platform/insights/summary', async (req) => ins.summary(RangeQ.parse(req.query ?? {}).range));
    a.get('/v1/admin/platform/insights/analytics', async (req) => ins.analytics(RangeQ.parse(req.query ?? {}).range));
    a.get('/v1/admin/platform/insights/demographics', async (req) => {
      // Demografi = data pengguna teragregasi: akses dicatat (siapa & kapan) SEBELUM data dikirim; gagal mencatat → gagal tertutup.
      await audit(db, { actorId: req.user!.sub, action: 'insights.demographics.view', entity: 'insights', data: { k: INSIGHTS_K_MIN }, ip: req.ip });
      return ins.demographics();
    });
  });
}
