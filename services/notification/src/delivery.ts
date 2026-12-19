import { render, toLoc } from './templates.js';
import { signUnsubscribe } from './unsubscribe.js';
import { brandedEmail, publicWebUrl, callService, DeliveryError, redactPhones, sendEmail, sendWhatsApp, wakeJob, type Job } from '@rave/service-kit';

/**
 * Worker kanal luar (REQ-NTF-01: pesan transaksional terkirim ≤ 60 detik).
 * - email / whatsapp → adapter EMAIL_PROVIDER / WHATSAPP_PROVIDER (service-kit/messaging). Default `log` di dev.
 * - push → belum ada provider & registrasi perangkat (aplikasi mobile) → SKIPPED, notifikasi in-app tetap tersimpan.
 * Alur: klaim batch (PENDING → SENDING) dalam transaksi singkat, kirim di luar transaksi, lalu tandai hasil.
 * Gagal sementara (timeout, 429, 5xx) dijadwalkan ulang dengan backoff eksponensial; gagal permanen → FAILED.
 */
const MAX_ATTEMPTS = 5;
const BATCH = 50;
const STALE_SENDING_MIN = 5;

const webUrl = publicWebUrl;

type Row = { id: string; channel: string; category: string; attempts: number; user_id: string; title: string; body: string; link: string | null; template: string | null; params: unknown };
type Contact = { email: string | null; phone: string | null; suspended: boolean; locale?: string | null } | null;

export const deliveryJob: Job = {
  name: 'deliveries',
  everyMs: 15_000,
  wake: true,
  async run({ db, log }) {
    // Worker yang mati di tengah pengiriman meninggalkan SENDING → kembalikan ke antrean.
    await db.query(`UPDATE deliveries SET status='PENDING', claimed_at=NULL WHERE status='SENDING' AND claimed_at < now() - make_interval(mins => $1)`, [STALE_SENDING_MIN]);

    // Push belum punya penyedia: tandai SKIPPED massal sebelum klaim, agar ribuan baris push (mis. notifikasi
    // pengikut artis) tidak mengantre di depan email/WA pembayaran & booking. Hapus setelah adapter push ada.
    await db.query(
      `UPDATE deliveries SET status='SKIPPED', attempts=attempts+1, last_error='push belum tersedia (aplikasi mobile & registrasi perangkat)'
        WHERE id IN (SELECT id FROM deliveries WHERE status='PENDING' AND channel='push' LIMIT 10000)`,
    );

    // Jam tenang (WIB, per kategori): email/WhatsApp yang jatuh di jendela tenang pengguna ditunda sampai jendela berakhir.
    // Kategori `system` (keamanan akun) dikecualikan. Jendela melewati tengah malam (mis. 22→7) didukung.
    await db.query(
      `WITH h AS (SELECT extract(hour FROM now() AT TIME ZONE 'Asia/Jakarta')::int AS h)
       UPDATE deliveries d SET next_attempt_at =
         (date_trunc('hour', now() AT TIME ZONE 'Asia/Jakarta') + (((p.quiet_end - h.h + 24) % 24) * interval '1 hour')) AT TIME ZONE 'Asia/Jakarta'
       FROM notifications n, preferences p, h
       WHERE d.id IN (SELECT id FROM deliveries WHERE status='PENDING' AND channel IN ('email','whatsapp') AND (next_attempt_at IS NULL OR next_attempt_at <= now()) LIMIT 10000)
         AND n.id = d.notification_id AND p.user_id = n.user_id AND p.category = n.category AND n.category <> 'system'
         AND p.quiet_start IS NOT NULL AND p.quiet_end IS NOT NULL AND p.quiet_start <> p.quiet_end
         AND (CASE WHEN p.quiet_start < p.quiet_end THEN h.h >= p.quiet_start AND h.h < p.quiet_end ELSE h.h >= p.quiet_start OR h.h < p.quiet_end END)`,
    );

    const rows = await db.tx(async (c) => {
      const r = await c.query(
        `SELECT d.id, d.channel, d.attempts, n.category, n.user_id, n.title, n.body, n.link, n.template, n.params FROM deliveries d JOIN notifications n ON n.id = d.notification_id
         WHERE d.status='PENDING' AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())
         ORDER BY d.created_at LIMIT ${BATCH} FOR UPDATE OF d SKIP LOCKED`,
      );
      if (r.rows.length) await c.query(`UPDATE deliveries SET status='SENDING', claimed_at=now() WHERE id = ANY($1::bigint[])`, [r.rows.map((x: Row) => x.id)]);
      return r.rows as Row[];
    });
    if (!rows.length) return;

    const contacts = new Map<string, Contact>();
    // 4xx (mis. 404 pengguna tidak ada) = permanen → SKIPPED. Timeout/5xx/tidak terjangkau = sementara → dilempar agar baris dijadwalkan
    // ulang dengan backoff (bukan hilang permanen saat iam restart). Sekali iam gagal di batch ini, sisa baris tidak menunggu timeout lagi.
    let iamDown: unknown = null;
    const contactOf = async (userId: string): Promise<Contact> => {
      if (contacts.has(userId)) return contacts.get(userId)!;
      if (iamDown) throw iamDown;
      try {
        contacts.set(userId, await callService<Contact>('notification', 'iam', `/internal/users/${userId}/contact`));
      } catch (e: any) {
        const permanent = typeof e?.status === 'number' && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
        if (!permanent) {
          iamDown = e;
          throw e;
        }
        contacts.set(userId, null);
      }
      return contacts.get(userId)!;
    };
    const finish = (id: string, status: string, extra: { error?: string; provider?: string; ref?: string } = {}) =>
      db.query(
        `UPDATE deliveries SET status=$2, attempts=attempts+1, claimed_at=NULL, last_error=$3, provider=$4, provider_ref=$5, sent_at = CASE WHEN $2='SENT' THEN now() ELSE sent_at END WHERE id=$1`,
        [id, status, extra.error ?? null, extra.provider ?? null, extra.ref ?? null],
      );

    for (const d of rows) {
      try {
        if (d.channel === 'push') {
          await finish(d.id, 'SKIPPED', { error: 'push belum tersedia (aplikasi mobile & registrasi perangkat)' });
          continue;
        }
        const contact = await contactOf(d.user_id);
        if (!contact || contact.suspended) {
          await finish(d.id, 'SKIPPED', { error: contact ? 'akun ditangguhkan' : 'kontak pengguna tidak tersedia' });
          continue;
        }
        // #69: render sesuai bahasa pengguna; baris lama (template NULL) memakai title/body tersimpan.
        const msg = render(d.template, d.params, toLoc(contact.locale), { title: d.title, body: d.body });
        const link = d.link ? (d.link.startsWith('http') ? d.link : webUrl() + d.link) : undefined;
        if (d.channel === 'email') {
          if (!contact.email) {
            await finish(d.id, 'SKIPPED', { error: 'pengguna tidak punya email' });
            continue;
          }
          const en = toLoc(contact.locale) === 'en';
          const unsub = `${webUrl()}/v1/notifications/unsubscribe?t=${signUnsubscribe(d.user_id, d.category)}`;
          const m = brandedEmail({
            heading: msg.title,
            lines: [msg.body],
            cta: link ? { label: en ? 'Open in RAVE' : 'Buka di RAVE', url: link } : undefined,
            footer: en
              ? `Manage email notifications in your RAVE account settings. Stop emails of this category: ${unsub}`
              : `Atur email notifikasi di Pengaturan akun RAVE. Berhenti menerima email kategori ini: ${unsub}`,
          });
          const r = await sendEmail({ to: contact.email, subject: msg.title.replace(/[\r\n]+/g, ' ').trim(), ...m, tag: 'notification' });
          await finish(d.id, 'SENT', { provider: r.provider, ref: r.id });
        } else if (d.channel === 'whatsapp') {
          if (!contact.phone) {
            await finish(d.id, 'SKIPPED', { error: 'pengguna tidak punya nomor WhatsApp' });
            continue;
          }
          const r = await sendWhatsApp({ to: contact.phone, text: `${msg.title}\n${msg.body}${link ? `\n${link}` : ''}`, lang: toLoc(contact.locale), notify: { title: msg.title, body: msg.body, link } });
          await finish(d.id, 'SENT', { provider: r.provider, ref: r.id });
        } else {
          await finish(d.id, 'SKIPPED', { error: `kanal tidak dikenal: ${d.channel}` });
        }
      } catch (e: any) {
        const retry = (e instanceof DeliveryError ? e.retryable : true) && d.attempts + 1 < MAX_ATTEMPTS;
        log.warn({ id: d.id, channel: d.channel, attempt: d.attempts + 1, retry, err: redactPhones(String(e?.message ?? e)) }, 'pengiriman notifikasi gagal');
        if (retry)
          await db.query(
            `UPDATE deliveries SET status='PENDING', attempts=attempts+1, claimed_at=NULL, last_error=$2, next_attempt_at = now() + make_interval(secs => $3) WHERE id=$1`,
            [d.id, redactPhones(String(e?.message ?? e)).slice(0, 500), 30 * 2 ** d.attempts],
          );
        else await finish(d.id, 'FAILED', { error: redactPhones(String(e?.message ?? e)).slice(0, 500) });
      }
    }
    // Batch penuh → kemungkinan masih ada antrean; lanjutkan segera tanpa menunggu interval cadangan.
    if (rows.length === BATCH) await wakeJob(db, 'deliveries');
  },
};
