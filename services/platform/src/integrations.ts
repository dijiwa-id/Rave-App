import { claimWaTest } from './wa-test-limit.js';
import { runStorageTest, storageMeta, transitionBetween } from './storage-integration.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { enabledSocialProviders, INTEGRATION_KINDS, INTEGRATION_PROVIDERS, SOCIAL_PROVIDERS, validateIntegration, type IntegrationKind } from '@rave/domain/integrations';
import {
  audit,
  badRequest,
  brandedEmail,
  callService,
  decryptSecrets,
  emailProvider,
  encryptSecrets,
  invalidateIntegration,
  maskSecret,
  requireService,
  sendWhatsAppWith,
  testWhatsAppMeta,
  normalizePhone,
  maskPhone,
  redactPhones,
  relayUrlProblem,
  whatsappProvider,
  HttpError,
  requireSuperAdmin,
  publicWebUrl,
  sendEmailWith,
  setIntegrationLoader,
  z,
  type Db,
  type IntegrationConfig,
  type ServiceContext,
} from '@rave/service-kit';

/**
 * Platform → Integrasi (khusus Super Admin): email (OTP & notifikasi) dan payment gateway.
 * - Rahasia dienkripsi (service-kit/integrations), tidak pernah dikirim ke browser; UI hanya melihat ••••1234.
 * - Service lain membaca via `GET /internal/integrations/:kind` (token service; /internal/* tidak diteruskan gateway).
 * - Tanpa baris di DB → service memakai env (perilaku lama); sumber aktif ditampilkan di dasbor.
 */

const kindParam = z.object({ kind: z.enum(['email', 'whatsapp', 'payment', 'social', 'storage']) });
const actorName = (req: FastifyRequest) => req.user?.name ?? req.user?.email ?? req.user?.sub ?? null;

/** Batas jumlah baris riwayat (default 20 = perilaku lama). */
export const INTEGRATION_HISTORY_DEFAULT = 20;
export const INTEGRATION_HISTORY_MAX = 200;

/** Parse filter riwayat: `kind` (whitelist, satu nilai) & `limit` (1..200; tak valid → default). Lempar 400 bila kind tak dikenal. */
export function parseIntegrationHistoryQuery(q: { kind?: unknown; limit?: unknown }): { kind: IntegrationKind | null; limit: number } {
  let kind: IntegrationKind | null = null;
  if (q.kind !== undefined && q.kind !== '') {
    if (typeof q.kind !== 'string' || !(INTEGRATION_KINDS as readonly string[]).includes(q.kind)) throw badRequest('Parameter kind tidak dikenal');
    kind = q.kind as IntegrationKind;
  }
  const n = typeof q.limit === 'string' ? Math.floor(Number(q.limit)) : NaN;
  const limit = Number.isFinite(n) && n >= 1 ? Math.min(n, INTEGRATION_HISTORY_MAX) : INTEGRATION_HISTORY_DEFAULT;
  return { kind, limit };
}

function queryHistory(db: Db, f: { kind: IntegrationKind | null; limit: number }) {
  return db.query(
    `SELECT kind, provider, changed, reason, actor_name, at FROM integration_history WHERE ($1::text IS NULL OR kind = $1) ORDER BY at DESC LIMIT $2`,
    [f.kind, f.limit],
  );
}

async function load(db: Db, kind: IntegrationKind): Promise<IntegrationConfig | null> {
  const r = await db.one(`SELECT * FROM integrations WHERE kind = $1`, [kind]);
  if (!r) return null;
  let secrets: Record<string, string> = {};
  try {
    secrets = decryptSecrets(r.secrets_enc);
  } catch {
    // Kunci enkripsi berganti (INTEGRATIONS_KEY/KYC_KEY) → rahasia lama tidak terbaca; dasbor meminta isi ulang.
    secrets = {};
  }
  return { kind, provider: r.provider, config: r.config ?? {}, secrets, updated_at: r.updated_at };
}

/** Ringkasan env (tanpa nilai rahasia) — ditampilkan bila dasbor belum diatur. */
function envSummary(kind: IntegrationKind) {
  if (kind === 'email') return { provider: emailProvider(), from: process.env.EMAIL_FROM ?? null };
  if (kind === 'whatsapp') return { provider: whatsappProvider(), phone_number_id: process.env.WA_PHONE_NUMBER_ID ? true : null };
  if (kind === 'social') {
    const on = enabledSocialProviders((k) => process.env[k]);
    return { provider: on.length ? 'oauth' : 'off', providers: on.join(', ') || null };
  }
  if (kind === 'storage') return { provider: (process.env.STORAGE_DRIVER ?? 'local').trim().toLowerCase() === 's3' ? 's3' : 'local', bucket: process.env.S3_BUCKET ?? null };
  return { provider: (process.env.PAYMENT_PROVIDER ?? 'sandbox').toLowerCase(), mode: process.env.MIDTRANS_MODE ?? null };
}

function view(kind: IntegrationKind, row: any, cfg: IntegrationConfig | null, decryptOk: boolean) {
  const def = cfg ? INTEGRATION_PROVIDERS[kind][cfg.provider] : undefined;
  const secretFields = (def?.fields ?? []).filter((f) => f.type === 'secret');
  return {
    kind,
    source: cfg ? 'dashboard' : 'env',
    provider: cfg?.provider ?? null,
    config: cfg?.config ?? {},
    secrets: Object.fromEntries(secretFields.map((f) => [f.key, maskSecret(cfg?.secrets[f.key])])),
    secrets_unreadable: !!row?.secrets_enc && !decryptOk,
    env: envSummary(kind),
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
    last_test: row?.last_test_at ? { at: row.last_test_at, ok: row.last_test_ok, message: row.last_test_message } : null,
  };
}

export async function integrationRoutes(app: FastifyInstance, { db }: ServiceContext) {
  // Service platform sendiri (mis. email uji) membaca DB-nya langsung, bukan HTTP ke dirinya.
  setIntegrationLoader((kind) => load(db, kind));

  app.get('/internal/integrations/:kind', { preHandler: requireService }, async (req) => {
    const { kind } = kindParam.parse(req.params);
    return { integration: await load(db, kind) };
  });

  await app.register(async (a) => {
    a.addHook('preHandler', requireSuperAdmin);
    // Konfigurasi & riwayat admin (nama aktor, nilai lama/baru) jangan disimpan cache browser/proxy.
    a.addHook('onSend', async (_req, reply) => {
      reply.header('cache-control', 'private, no-store');
    });

    /** Riwayat saja (ringan, tanpa konfigurasi): filter `kind=` & `limit=` (tab Riwayat per integrasi). */
    a.get('/v1/admin/platform/integrations/history', async (req) => ({ data: await queryHistory(db, parseIntegrationHistoryQuery(req.query as any)) }));

    a.get('/v1/admin/platform/integrations', async (req) => {
      const out = [];
      for (const kind of INTEGRATION_KINDS) {
        const row = await db.one(`SELECT * FROM integrations WHERE kind = $1`, [kind]);
        let ok = true;
        if (row?.secrets_enc) {
          try {
            decryptSecrets(row.secrets_enc);
          } catch {
            ok = false;
          }
        }
        const cfg = await load(db, kind);
        out.push({ ...view(kind, row, cfg, ok), ...(kind === 'storage' ? { storage: await storageMeta(cfg) } : {}) });
      }
      const history = await queryHistory(db, parseIntegrationHistoryQuery(req.query as any));
      return { data: out, history, webhook_url: `${publicWebUrl()}/v1/webhooks/pg/midtrans`, whatsapp_webhook_url: `${publicWebUrl()}/v1/webhooks/whatsapp`, oauth_redirects: Object.fromEntries(SOCIAL_PROVIDERS.map((p) => [p, `${publicWebUrl()}/v1/auth/oauth/${p}/callback`])) };
    });

    /**
     * Simpan. `secrets`: nilai baru = ganti, `null` = hapus, kunci tidak disebut = pertahankan (bila provider sama).
     * Mengganti provider membuang rahasia provider lama.
     */
    a.put('/v1/admin/platform/integrations/:kind', async (req) => {
      const { kind } = kindParam.parse(req.params);
      const b = z
        .object({
          provider: z.string().min(2).max(40),
          config: z.record(z.string(), z.string().max(500)).default({}),
          secrets: z.record(z.string(), z.string().max(2000).nullable()).default({}),
          reason: z.string().trim().min(5, 'Alasan minimal 5 karakter').max(500),
        })
        .parse(req.body);
      const def = INTEGRATION_PROVIDERS[kind][b.provider];
      if (!def) throw badRequest(`Provider tidak dikenal: ${b.provider}`);
      const prev = await load(db, kind);
      const keep = prev && prev.provider === b.provider ? { ...prev.secrets } : {};
      const secretKeys = new Set(def.fields.filter((f) => f.type === 'secret').map((f) => f.key));
      for (const [k, v] of Object.entries(b.secrets)) {
        if (!secretKeys.has(k)) throw badRequest(`Field rahasia tidak dikenal: ${k}`);
        if (v === null || v.trim() === '') delete keep[k];
        else keep[k] = v.trim();
      }
      for (const k of Object.keys(keep)) if (!secretKeys.has(k)) delete keep[k];
      const config = Object.fromEntries(Object.entries(b.config).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v !== ''));
      const errors = validateIntegration(kind, b.provider, config, new Set(Object.keys(keep)));
      if (errors.length) throw badRequest('Konfigurasi integrasi tidak valid: ' + errors.map((e) => e.message).join('; '), { type: 'https://rave.id/problems/validation', errors });

      // Relay webhook (email/WhatsApp BSP): di produksi host internal/privat ditolak (SSRF ke jaringan Docker/VPS/metadata).
      for (const f of def.fields.filter((f) => f.type === 'url')) {
        const bad = config[f.key] ? relayUrlProblem(config[f.key]!) : null;
        if (bad) throw badRequest(`Konfigurasi integrasi tidak valid: ${bad}`, { type: 'https://rave.id/problems/validation', errors: [{ path: f.key, message: bad }] });
      }

      const changed = [
        ...(prev?.provider !== b.provider ? ['provider'] : []),
        ...Object.keys({ ...prev?.config, ...config }).filter((k) => (prev?.config?.[k] ?? '') !== (config[k] ?? '')),
        ...[...secretKeys].filter((k) => (prev?.secrets?.[k] ?? '') !== (keep[k] ?? '')),
      ];
      await db.tx(async (c) => {
        await c.query(
          `INSERT INTO integrations (kind, provider, config, secrets_enc, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5, now())
           ON CONFLICT (kind) DO UPDATE SET provider=$2, config=$3, secrets_enc=$4, updated_by=$5, updated_at=now(),
             last_test_at = CASE WHEN integrations.provider = $2 THEN integrations.last_test_at END,
             last_test_ok = CASE WHEN integrations.provider = $2 THEN integrations.last_test_ok END,
             last_test_message = CASE WHEN integrations.provider = $2 THEN integrations.last_test_message END`,
          [kind, b.provider, JSON.stringify(config), Object.keys(keep).length ? encryptSecrets(keep) : null, actorName(req)],
        );
        await c.query(`INSERT INTO integration_history (kind, provider, changed, reason, actor_id, actor_name) VALUES ($1,$2,$3,$4,$5,$6)`, [
          kind,
          b.provider,
          changed,
          b.reason,
          req.user!.sub,
          actorName(req),
        ]);
        // Audit tanpa nilai rahasia — hanya nama field yang berubah.
        await audit(c, { actorId: req.user!.sub, action: 'integration.update', entity: 'integration', entityId: kind, data: { provider: b.provider, changed, reason: b.reason }, ip: req.ip });
      });
      invalidateIntegration(kind);
      const row = await db.one(`SELECT * FROM integrations WHERE kind = $1`, [kind]);
      const saved = await load(db, kind);
      return { ...view(kind, row, saved, true), ...(kind === 'storage' ? { storage: await storageMeta(saved, transitionBetween(prev, saved)) } : {}) };
    });

    /** Kembali ke env (hapus konfigurasi dasbor). */
    a.delete('/v1/admin/platform/integrations/:kind', async (req) => {
      const { kind } = kindParam.parse(req.params);
      const { reason } = z.object({ reason: z.string().trim().min(5).max(500) }).parse(req.body ?? {});
      const prevCfg = kind === 'storage' ? await load(db, kind) : null;
      await db.tx(async (c) => {
        const r = await c.query(`DELETE FROM integrations WHERE kind = $1 RETURNING provider`, [kind]);
        if (r.rowCount) {
          await c.query(`INSERT INTO integration_history (kind, provider, changed, reason, actor_id, actor_name) VALUES ($1,'(env)','{reset}',$2,$3,$4)`, [kind, reason, req.user!.sub, actorName(req)]);
          await audit(c, { actorId: req.user!.sub, action: 'integration.reset', entity: 'integration', entityId: kind, data: { reason }, ip: req.ip });
        }
      });
      invalidateIntegration(kind);
      return { ...view(kind, null, null, true), ...(kind === 'storage' ? { storage: await storageMeta(null, transitionBetween(prevCfg, null)) } : {}) };
    });

    /** Ringkasan status pengiriman WhatsApp 24 jam terakhir (webhook Meta, dicatat service notification). */
    a.get('/v1/admin/platform/integrations/whatsapp/delivery', async () =>
      callService<{ last_24h: Record<string, number>; last_event_at: string | null }>('platform', 'notification', '/internal/whatsapp/stats').catch(() => ({ last_24h: {}, last_event_at: null, unavailable: true })),
    );

    /** Uji konfigurasi tersimpan: email → kirim email uji; payment → cek kredensial ke penyedia (tanpa transaksi). */
    a.post('/v1/admin/platform/integrations/:kind/test', async (req) => {
      const { kind } = kindParam.parse(req.params);
      const b = z.object({ to: z.string().max(120).optional(), mode: z.enum(['template', 'text']).default('template') }).parse(req.body ?? {});
      if (kind === 'email' && b.to !== undefined && !z.string().email().safeParse(b.to).success) throw badRequest('Alamat tujuan email uji tidak valid');
      const cfg = await load(db, kind);
      if (!cfg) throw badRequest('Simpan konfigurasi di dasbor terlebih dahulu (saat ini memakai env)');
      let result: { ok: boolean; message: string; message_en?: string };
      if (kind === 'whatsapp') {
        if (INTEGRATION_PROVIDERS.whatsapp[cfg.provider]?.inert) result = { ok: false, message: 'Provider "log" tidak mengirim WhatsApp — pilih provider nyata.', message_en: 'Provider "log" does not send WhatsApp — choose a real provider.' };
        else if (b.to) {
          // Kirim pesan uji ke nomor yang diisi admin (rate-limited & diaudit); isi hanya kode uji 000000 / teks uji, tanpa data pengguna.
          const phone = normalizePhone(b.to);
          if (!phone) throw badRequest('Nomor tujuan WhatsApp tidak valid');
          const claim = await claimWaTest(db, { kind: 'send', actor: req.user!.sub, dest: phone.e164 });
          if (!claim.ok) throw new HttpError(429, 'Too Many Requests', claim.scope === 'dest' ? 'Batas pesan uji ke nomor ini tercapai, coba lagi nanti' : 'Batas pesan uji WhatsApp tercapai, coba lagi nanti');
          const sender = { provider: cfg.provider, get: (k: string) => cfg.secrets[k] || cfg.config[k] || undefined };
          try {
            const r = await sendWhatsAppWith(sender, { to: phone.e164, text: 'Pesan uji RAVE: konfigurasi WhatsApp berhasil. / RAVE test message: WhatsApp configuration works.', ...(b.mode === 'template' ? { otpCode: '000000' } : {}) });
            result = {
              ok: true,
              message: `Terkirim ke ${maskPhone(phone.e164)} lewat ${r.provider}${r.id ? ` (id ${r.id})` : ''}.${b.mode === 'template' ? ' Isi: templat OTP dengan kode uji 000000 (abaikan).' : ' Pesan bebas hanya diterima bila penerima menghubungi nomor bisnis dalam 24 jam terakhir.'}`,
              message_en: `Sent to ${maskPhone(phone.e164)} via ${r.provider}${r.id ? ` (id ${r.id})` : ''}.${b.mode === 'template' ? ' Content: OTP template with test code 000000 (ignore it).' : ' Free-form messages are only delivered if the recipient messaged the business number in the last 24 hours.'}`,
            };
          } catch (e: any) {
            const m = redactPhones(String(e?.message ?? e));
            result = { ok: false, message: `Gagal mengirim: ${m}`, message_en: `Send failed: ${m}` };
          }
          await audit(db, { actorId: req.user!.sub, action: 'integration.test_send', entity: 'integration', entityId: kind, data: { provider: cfg.provider, mode: b.mode, to: maskPhone(phone.e164), ok: result.ok }, ip: req.ip });
        } else if (cfg.provider === 'meta') {
          const claim = await claimWaTest(db, { kind: 'conn', actor: req.user!.sub });
          if (!claim.ok) throw new HttpError(429, 'Too Many Requests', 'Batas pesan uji WhatsApp tercapai, coba lagi nanti');
          result = await testWhatsAppMeta((k) => cfg.secrets[k] || cfg.config[k] || undefined);
        }
        else throw badRequest('Provider webhook tidak punya uji koneksi; isi nomor tujuan untuk mengirim pesan uji');
      } else if (kind === 'email') {
        const to = b.to ?? req.user!.email;
        if (!to) throw badRequest('Alamat tujuan email uji wajib diisi');
        if (INTEGRATION_PROVIDERS.email[cfg.provider]?.inert) result = { ok: false, message: 'Provider "log" tidak mengirim email — pilih provider nyata.' };
        else {
          try {
            const m = brandedEmail({
              heading: 'Email uji RAVE',
              lines: [`Konfigurasi email ${cfg.provider} berhasil mengirim pesan ini.`, `Dikirim ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB oleh ${actorName(req) ?? 'Super Admin'}.`],
            });
            const r = await sendEmailWith({ provider: cfg.provider, get: (k) => cfg.secrets[k] || cfg.config[k] || undefined }, { to, subject: 'Email uji RAVE', ...m, tag: 'test' });
            result = { ok: true, message: `Terkirim ke ${to} lewat ${r.provider}${r.id ? ` (id ${r.id})` : ''}. Periksa kotak masuk & folder spam.` };
          } catch (e: any) {
            result = { ok: false, message: e?.message ?? String(e) };
          }
        }
      } else if (kind === 'storage') {
        // Probe nyata PUT/HEAD/GET/DELETE + presign di prefiks _rave-probe/; pesan ID/EN tanpa host/kunci.
        const probe = await runStorageTest(cfg);
        await db.query(`UPDATE integrations SET last_test_at = now(), last_test_ok = $2, last_test_message = $3 WHERE kind = $1`, [kind, probe.ok, probe.message.slice(0, 1200)]);
        await audit(db, { actorId: req.user!.sub, action: 'integration.test', entity: 'integration', entityId: kind, data: { provider: cfg.provider, ok: probe.ok, failed_step: probe.failed_step }, ip: req.ip });
        return probe;
      } else if (kind === 'social') {
        // Tidak ada API "cek kredensial" lintas provider — tampilkan provider aktif & Redirect URI yang harus didaftarkan.
        const on = cfg.provider === 'oauth' ? enabledSocialProviders((k) => cfg.secrets[k] || cfg.config[k] || undefined) : [];
        const base = publicWebUrl();
        result = on.length
          ? { ok: true, message: `Aktif: ${on.join(', ')}. Redirect URI: ${on.map((p) => `${base}/v1/auth/oauth/${p}/callback`).join(' · ')}` }
          : { ok: false, message: 'Belum ada provider dengan kredensial lengkap.' };
      } else {
        result = await callService<{ ok: boolean; message: string }>('platform', 'finance', '/internal/payment/test', {
          method: 'POST',
          body: { provider: cfg.provider, server_key: cfg.secrets.MIDTRANS_SERVER_KEY, client_key: cfg.secrets.MIDTRANS_CLIENT_KEY || cfg.config.MIDTRANS_CLIENT_KEY, mode: cfg.config.MIDTRANS_MODE },
        }).catch((e: any) => ({ ok: false, message: `Service finance tidak terjangkau: ${e?.message ?? e}` }));
      }
      await db.query(`UPDATE integrations SET last_test_at = now(), last_test_ok = $2, last_test_message = $3 WHERE kind = $1`, [kind, result.ok, result.message.slice(0, 1200)]);
      await audit(db, { actorId: req.user!.sub, action: 'integration.test', entity: 'integration', entityId: kind, data: { provider: cfg.provider, ok: result.ok }, ip: req.ip });
      return result;
    });
  });
}
