import cors from '@fastify/cors';
import { setIntegrationCaller } from './integrations.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { attachUser, requireService } from './auth.js';
import { refreshSettings, settings, startSettingsListener } from './settings.js';
import { createBus, type Consumers } from './bus.js';
import { config, INSTANCE_ID } from './config.js';
import { createDb, migrate, type Db } from './db.js';
import { errorHandler } from './errors.js';
import { MAX_PARAM_LENGTH } from './http-limits.js';
import { BUILD_INFO } from './version.js';
import { flushErrorReports, initErrorReporting, reportError } from './error-report.js';
import { installObservability } from './metrics.js';
import { currentRequestId, genRequestId } from './request-context.js';
import { logSerializers } from './log-serializers.js';

export interface ServiceContext {
  name: string;
  db: Db;
  log: FastifyInstance['log'];
  bus: ReturnType<typeof createBus>;
}

/** Saluran NOTIFY job. */
export const jobChannel = (name: string) => `rave_job_${name}`.replace(/[^a-z0-9_]/gi, '_');
/** Bangunkan job ber-`wake` (setelah enqueue). Di dalam transaksi: terkirim saat commit. */
export async function wakeJob(q: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, name: string) {
  await q.query(`SELECT pg_notify($1, '')`, [jobChannel(name)]);
}

/** Batas aman interval dinamis: nilai tidak valid/terlalu kecil tidak boleh membuat loop rapat. */
const MIN_DYNAMIC_MS = 250;

/**
 * Timer berulang dengan interval yang dibaca ulang setiap putaran (rantai setTimeout, bukan setInterval), mis.
 * dari pengaturan platform → perubahan berlaku tanpa restart, paling lambat satu interval lama kemudian.
 * Interval tidak valid / < 250 ms dibulatkan ke 250 ms (tidak pernah loop rapat). Mengembalikan fungsi pembatal.
 */
export function scheduleEvery(getMs: () => number, fn: () => void): () => void {
  let cancelled = false;
  let timer: NodeJS.Timeout | null = null;
  const ms = () => {
    let v = NaN;
    try {
      v = Number(getMs());
    } catch {
      /* pembaca interval gagal → batas aman */
    }
    return Number.isFinite(v) && v >= MIN_DYNAMIC_MS ? v : MIN_DYNAMIC_MS;
  };
  const loop = () => {
    if (cancelled) return;
    try {
      fn();
    } finally {
      if (!cancelled) timer = setTimeout(loop, ms());
    }
  };
  timer = setTimeout(loop, ms());
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

export interface Job {
  name: string;
  /**
   * Interval polling. Untuk job ber-`wake` ini hanya jaring pengaman (retry, pekerjaan macet, sinyal terlewat).
   * Fungsi → dibaca ulang setiap putaran (mis. dari pengaturan platform), jadi perubahan berlaku tanpa restart
   * paling lambat satu interval lama kemudian.
   */
  everyMs: number | (() => number);
  /** Bangunkan job segera lewat NOTIFY `rave_job_<name>` — produsen memanggil `wakeJob(q, name)` setelah enqueue. */
  wake?: boolean;
  run: (ctx: ServiceContext) => Promise<void>;
}

export interface ServiceDefinition {
  name: string;
  /** Schema Postgres milik service (database-per-service secara logis). */
  schema: string;
  port: number;
  migrationsDir: URL;
  routes: (app: FastifyInstance, ctx: ServiceContext) => Promise<void> | void;
  consumers?: (ctx: ServiceContext) => Consumers;
  jobs?: Job[];
  /** Metrik ringkas untuk dasbor Super Admin → `GET /internal/stats` (token service). */
  stats?: (ctx: ServiceContext) => Promise<Record<string, unknown>>;
  /** Seed data demo (idempoten). Dijalankan dengan argumen CLI `seed`. */
  seed?: (ctx: ServiceContext) => Promise<void>;
  /** Dipanggil saat shutdown sebelum DB ditutup (mis. menghentikan proses anak). */
  onShutdown?: (ctx: ServiceContext) => Promise<void> | void;
}

/**
 * Bootstrap standar microservice RAVE.
 * CLI: `tsx src/index.ts`          → migrate + serve
 *      `tsx src/index.ts migrate`  → migrate saja
 *      `tsx src/index.ts seed`     → migrate + seed
 */
export function createService(def: ServiceDefinition) {
  const app = Fastify({
    // Service hanya dijangkau dari jaringan privat (gateway menulis ulang x-forwarded-for = IP klien asli). Percayai header itu
    // HANYA dari alamat privat/loopback, agar req.ip (audit log, rate limit) = IP klien, bukan IP gateway (#17).
    trustProxy: ['loopback', 'linklocal', 'uniquelocal'],
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      transport: undefined,
      serializers: logSerializers, // url permintaan tanpa token/kode di query (#37)
      base: { svc: def.name, instance: INSTANCE_ID },
      // request_id di SETIAP baris log (juga log yang ditulis lewat ctx.log di dalam alur permintaan), selain reqId bawaan.
      mixin: () => {
        const id = currentRequestId();
        return id ? { request_id: id } : {};
      },
    },
    genReqId: genRequestId, // x-request-id masuk hanya dipakai bila wajar (request-context.ts)
    bodyLimit: 5 * 1024 * 1024,
    // Slug berita (≤ 120) & token melebihi bawaan 100 → 414 (bug-hunt #3).
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
  });
  initErrorReporting(def.name); // aktif hanya bila SENTRY_DSN diset
  const db = createDb(def.schema);
  const log = app.log;
  const bus = createBus(db, def.name, (o, m) => log.warn(o, m));
  const ctx: ServiceContext = { name: def.name, db, log, bus };
  setIntegrationCaller(def.name);
  const timers: NodeJS.Timeout[] = [];
  const cancels: (() => void)[] = [];
  let settingsListener: ReturnType<typeof startSettingsListener> | null = null;
  let stopping = false;

  app.decorateRequest('user', null);
  installObservability(app, { service: def.name, pool: db.pool }); // request_id async-context; /metrics bila METRICS_ENABLED=1
  app.addHook('onRequest', attachUser);
  app.setErrorHandler(errorHandler);
  app.register(cors, { origin: true, credentials: true });
  app.get('/healthz', async () => ({ status: 'ok', service: def.name, version: BUILD_INFO.version, commit: BUILD_INFO.commit }));
  app.get('/readyz', async () => {
    await db.query('SELECT 1');
    return { status: 'ready', service: def.name, version: BUILD_INFO.version };
  });
  // Audit log schema service ini untuk viewer lintas-service (IAM → /v1/admin/iam/audit-logs/all). Hanya token service.
  app.get('/internal/audit-logs', { preHandler: requireService }, async (req) => {
    const q = req.query as { limit?: string; before?: string; entity?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const before = q.before && !Number.isNaN(Date.parse(q.before)) ? q.before : null;
    const rows = await db.query(
      `SELECT id, actor_id, action, entity, entity_id, data, ip, created_at FROM audit_logs
        WHERE ($1::timestamptz IS NULL OR created_at < $1) AND ($2::text IS NULL OR entity = $2)
        ORDER BY created_at DESC, id DESC LIMIT $3`,
      [before, q.entity || null, limit],
    );
    return { service: def.name, data: rows };
  });
  const startedAt = Date.now();
  app.get('/internal/stats', { preHandler: requireService }, async () => {
    const mem = process.memoryUsage();
    return {
      service: def.name,
      instance: INSTANCE_ID,
      pid: process.pid,
      build: BUILD_INFO,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      memory_mb: Math.round(mem.rss / 1048576),
      settings_loaded_at: settings.loadedAt() ? new Date(settings.loadedAt()!).toISOString() : null,
      settings_version: settings.version(),
      metrics: def.stats ? await def.stats(ctx) : {},
    };
  });

  /**
   * Tunggu Postgres siap sebelum migrasi. Service bisa start lebih dulu dari DB (restart Docker/host, failover DB terkelola);
   * tanpa ini proses langsung mati — di bawah `tsx watch` (dev) container tetap "running" tetapi service tidak melayani.
   * Batas: DB_WAIT_TIMEOUT_MS (default 120 dtk), lalu gagal seperti biasa agar orkestrator me-restart.
   */
  async function waitForDb() {
    const deadline = Date.now() + Number(process.env.DB_WAIT_TIMEOUT_MS ?? 120_000);
    for (let attempt = 1; ; attempt++) {
      try {
        await db.query('SELECT 1');
        if (attempt > 1) log.info({ attempt }, 'database siap');
        return;
      } catch (err: any) {
        if (Date.now() >= deadline) throw err;
        if (attempt === 1 || attempt % 5 === 0) log.warn({ attempt, err: err?.message }, 'database belum siap — mencoba lagi');
        await new Promise((r) => setTimeout(r, Math.min(1000 * attempt, 5000)));
      }
    }
  }

  async function start() {
    const cmd = process.argv[2];
    await waitForDb();
    await migrate(db, def.migrationsDir, (m) => log.info(m));
    if (cmd === 'migrate') return shutdown(0);
    if (cmd === 'seed') {
      // Akun demo (superadmin@rave.id dll.) tidak boleh muncul di produksi tanpa sengaja.
      if (!config.isDev && process.env.RAVE_ALLOW_SEED !== '1') {
        log.error('seed ditolak di produksi (set RAVE_ALLOW_SEED=1 bila memang disengaja)');
        return shutdown(1);
      }
      if (def.seed) await def.seed(ctx);
      await bus.relayOnce();
      log.info('seed selesai');
      return shutdown(0);
    }
    await app.register(async (scoped) => {
      await def.routes(scoped, ctx);
    });
    // Pengaturan platform dimuat SEBELUM menerima permintaan: tanpa ini service sempat melayani nilai bawaan registri
    // (mis. saklar penjualan yang dimatikan Super Admin terbaca menyala beberapa detik setelah restart/deploy).
    // Platform belum siap (start bersamaan) → coba lagi hingga ±20 dtk, lalu lanjut dengan bawaan + refresh berkala.
    const settingsDeadline = Date.now() + 20_000; // batas total, termasuk waktu tunggu tiap permintaan
    while (!(await refreshSettings(def.name)) && Date.now() < settingsDeadline) await new Promise((r) => setTimeout(r, 1000));
    await app.listen({ port: def.port, host: process.env.HOST ?? '0.0.0.0' });
    await bus.startRelay();
    // Lalu LISTEN/NOTIFY `rave_settings` (setiap replika, termasuk platform — platform memuat dari DB lewat
    // setSettingsLoader) + event bus + refresh berkala sebagai jaring pengaman.
    timers.push(setInterval(() => void refreshSettings(def.name), 60_000));
    settingsListener = startSettingsListener(def.name, { log: (o, m) => log.warn(o, m) });
    const own = def.consumers ? def.consumers(ctx) : {};
    await bus.consume({
      ...own,
      'platform.settings.updated': async (e, tx) => {
        settings.applyVersioned(e.payload.changes, e.payload.version);
        if (own['platform.settings.updated']) await own['platform.settings.updated'](e, tx);
      },
    });
    for (const j of def.jobs ?? []) {
      // Satu job tidak pernah berjalan tumpang tindih. Sinyal yang datang saat job berjalan dicatat lalu dijalankan
      // sekali lagi setelahnya (bukan dibuang) agar pekerjaan baru tidak menunggu interval berikutnya.
      let running = false;
      let again = false;
      const tick = () => {
        if (stopping) return;
        if (running) {
          again = true;
          return;
        }
        running = true;
        again = false;
        j.run(ctx)
          .catch((e) => log.error({ err: e?.message, job: j.name }, 'job gagal'))
          .finally(() => {
            running = false;
            if (again) tick();
          });
      };
      const every = j.everyMs;
      if (typeof every === 'number') timers.push(setInterval(tick, every));
      else cancels.push(scheduleEvery(every, tick));
      if (j.wake) await bus.listen(jobChannel(j.name), tick);
    }
    log.info({ port: def.port, bus: config.busDriver, instance: INSTANCE_ID }, `${def.name} siap`);
  }

  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    // Batas keras: koneksi stream panjang (HLS, unduhan) tidak boleh menahan shutdown selamanya.
    setTimeout(() => process.exit(code || 1), 10_000).unref();
    timers.forEach(clearInterval);
    cancels.forEach((c) => c());
    await settingsListener?.close().catch(() => {});
    await bus.close().catch(() => {});
    await app.close().catch(() => {});
    await Promise.resolve(def.onShutdown?.(ctx)).catch((e) => log.error({ err: e?.message }, 'onShutdown gagal'));
    await db.close().catch(() => {});
    process.exit(code);
  }
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
  // Promise yang lupa ditangani dicatat (bukan mematikan proses diam-diam); exception fatal → shutdown rapi.
  process.on('unhandledRejection', (e: any) => {
    log.error({ err: e?.message ?? String(e), stack: e?.stack }, 'unhandled rejection');
    reportError(e, { extra: { kind: 'unhandledRejection' } });
  });
  process.on('uncaughtException', (e) => {
    log.fatal({ err: e.message, stack: e.stack }, 'uncaught exception — shutdown');
    reportError(e, { extra: { kind: 'uncaughtException' } });
    // Beri pelapor sampai 1 dtk untuk mengirim sebelum proses keluar.
    void flushErrorReports(1000).finally(() => void shutdown(1));
  });

  return { app, ctx, start };
}
