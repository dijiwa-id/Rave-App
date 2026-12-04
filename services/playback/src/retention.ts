// Retensi & agregasi play_events (issue #5). play_events adalah log putar mentah (start, progress tiap 15 dtk, complete,
// skip) yang tumbuh tanpa batas. Royalti TIDAK membacanya (dasar royalti = qualified_streams lewat
// /internal/royalty/streams), analitik membaca agg_* — jadi log mentah boleh diringkas lalu dihapus, asalkan periode
// royalti waktunya sudah ditutup (jejak audit periode terbuka tetap utuh).
//
// Batas hapus = min(akhir periode royalti tertutup terakhir, now() - `streaming.play_events_retention_days`). Periode
// tertutup diketahui dari event `finance.royalty.period_published` (read model `royalty_closed`); belum pernah menerima
// event → tidak ada yang dihapus.
import { PERIOD_RE, periodRange } from '@rave/domain';
import { settings, type Consumers, type Db, type Job } from '@rave/service-kit';

/** Retensi minimum log mentah (hari) — dijaga di kode walau pengaturan disetel lebih kecil. */
export const PLAY_EVENTS_MIN_RETENTION_DAYS = 90;
/** Baris per statement (jauh di bawah statement_timeout 30 dtk) dan batas putaran per jalan job. */
export const RETENTION_BATCH = 5000;
export const RETENTION_ROUNDS = 20;
const DAY_MS = 86_400_000;

/**
 * Batas waktu hapus (eksklusif) atau null bila belum ada periode royalti tertutup. Tidak pernah melewati akhir
 * periode tertutup (periode terbuka tidak tersentuh) dan tidak pernah lebih baru dari retensi minimum.
 */
export function retentionCutoff(now: Date, retentionDays: number, closedThrough: string | null | undefined): Date | null {
  if (!closedThrough || !PERIOD_RE.test(closedThrough)) return null;
  const days = Math.max(PLAY_EVENTS_MIN_RETENTION_DAYS, Number.isFinite(retentionDays) ? Math.ceil(retentionDays) : 0);
  return new Date(Math.min(now.getTime() - days * DAY_MS, periodRange(closedThrough).to.getTime()));
}

/**
 * Satu batch: ambil `batch` baris dengan id terkecil (PK, tanpa indeks tambahan — id bigserial naik bersama
 * received_at), hapus yang received_at < cutoff, dan tambahkan ke play_events_daily dalam SATU statement. Baris
 * dihitung ke agregat tepat ketika terhapus → jalan ulang/tumpang tindih tidak pernah menghitung dua kali.
 */
const BATCH_SQL = `
WITH head AS (
  SELECT id, received_at FROM play_events ORDER BY id LIMIT $2
), del AS (
  DELETE FROM play_events p USING head h WHERE p.id = h.id AND h.received_at < $1
  RETURNING p.received_at, p.track_id, p.episode_id, p.type, p.played_ms
), up AS (
  INSERT INTO play_events_daily AS d (date, track_id, episode_id, type, events, played_ms)
  SELECT (received_at AT TIME ZONE 'Asia/Jakarta')::date, track_id, episode_id, type, count(*), coalesce(sum(played_ms), 0)
    FROM del GROUP BY 1, 2, 3, 4
  ON CONFLICT ON CONSTRAINT play_events_daily_key
  DO UPDATE SET events = d.events + EXCLUDED.events, played_ms = d.played_ms + EXCLUDED.played_ms
)
SELECT (SELECT count(*) FROM head)::int AS scanned, (SELECT count(*) FROM del)::int AS deleted`;

export async function purgePlayEvents(db: Pick<Db, 'one'>, cutoff: Date, opts: { batch?: number; rounds?: number } = {}): Promise<number> {
  const batch = opts.batch ?? RETENTION_BATCH;
  const rounds = opts.rounds ?? RETENTION_ROUNDS;
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const r = await db.one<{ scanned: number; deleted: number }>(BATCH_SQL, [cutoff, batch]);
    const scanned = r?.scanned ?? 0;
    const deleted = r?.deleted ?? 0;
    total += deleted;
    // Batas tercapai (ada baris ≥ cutoff di kepala tabel) atau tabel habis → berhenti; sisa diambil jalan berikutnya.
    if (deleted < scanned || scanned < batch || deleted === 0) break;
  }
  return total;
}

export const playEventsRetentionJob: Job = {
  name: 'play-events-retention',
  everyMs: 10 * 60_000,
  async run({ db, log }) {
    const st = await db.one<{ closed_through: string }>(`SELECT closed_through FROM royalty_closed WHERE id = 1`);
    const cutoff = retentionCutoff(new Date(), settings.num('streaming.play_events_retention_days'), st?.closed_through);
    if (!cutoff) return;
    const purged = await purgePlayEvents(db, cutoff);
    if (purged) log.info({ purged, cutoff: cutoff.toISOString(), closedThrough: st?.closed_through }, 'play_events lama diringkas & dihapus');
  },
};

export function retentionConsumers(): Consumers {
  return {
    // Read model batas periode tertutup. Idempoten (nilai sama saat diputar ulang); event lebih lama (mis. dead letter
    // yang diproses ulang) tidak menimpa nilai yang lebih baru.
    'finance.royalty.period_published': async (e, tx) => {
      const { closedThrough, publishedAt } = e.payload;
      const at = new Date(publishedAt);
      if (!PERIOD_RE.test(closedThrough) || Number.isNaN(at.getTime())) {
        throw new Error(`finance.royalty.period_published tidak valid: closedThrough=${closedThrough} publishedAt=${publishedAt}`);
      }
      await tx.query(
        `INSERT INTO royalty_closed (id, closed_through, event_at) VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET closed_through = EXCLUDED.closed_through, event_at = EXCLUDED.event_at, updated_at = now()
          WHERE royalty_closed.event_at <= EXCLUDED.event_at`,
        [closedThrough, at],
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Purge `sessions` (hasil pemindaian): satu baris per pemutaran (termasuk anonim) tumbuh tanpa batas. Dasar royalti
// (qualified_streams) dan analitik (agg_*) tidak membacanya; yang masih membaca: fraudCheck (jendela dua arah putar offline,
// umur laporan maks `download.report_max_age_days` = 35 hari) dan laporan 30 hari → simpan 45 hari lalu hapus per batch.
// ---------------------------------------------------------------------------------------------------------------------
export const SESSIONS_RETENTION_DAYS = 45;
export const SESSIONS_BATCH = 5000;
export const SESSIONS_ROUNDS = 20;

export async function purgeSessions(db: Pick<Db, 'one'>, now = new Date(), opts: { batch?: number; rounds?: number } = {}): Promise<number> {
  const cutoff = new Date(now.getTime() - SESSIONS_RETENTION_DAYS * DAY_MS);
  const batch = opts.batch ?? SESSIONS_BATCH;
  let total = 0;
  for (let i = 0; i < (opts.rounds ?? SESSIONS_ROUNDS); i++) {
    const r = await db.one<{ n: number }>(
      `WITH del AS (DELETE FROM sessions WHERE ctid = ANY(ARRAY(SELECT ctid FROM sessions WHERE expires_at < $1 LIMIT $2)) RETURNING 1) SELECT count(*)::int AS n FROM del`,
      [cutoff, batch],
    );
    const n = r?.n ?? 0;
    total += n;
    if (n < batch) break;
  }
  return total;
}

export const sessionsPurgeJob: Job = {
  name: 'sessions-purge',
  everyMs: 30 * 60_000,
  async run({ db, log }) {
    const purged = await purgeSessions(db);
    if (purged) log.info({ purged }, 'sesi pemutaran lama dihapus');
  },
};
