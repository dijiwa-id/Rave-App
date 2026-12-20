// Email "invoice lunas" + lampiran PDF (RAVE Premium pengguna & RAVE Pro organisasi) — #116 tahap 2.
// Idempoten: `invoice_emails.invoice_id` PRIMARY KEY, diisi dalam transaksi yang menandai pesanan PAID (applyPaid*), sehingga
// webhook/event berulang tidak menambah baris. Pengiriman dilakukan job (render PDF + email = HTTP, tidak pernah dalam transaksi
// yang memegang kunci). Klaim baris `PENDING → SENDING` dijaga di DB (FOR UPDATE SKIP LOCKED); gagal sementara → backoff,
// gagal permanen / habis percobaan → FAILED (terlihat di tabel, tidak diulang). Penerima: pembayar invoice (payer_user_id).
// Jaminan: paling banyak satu email per invoice kecuali proses mati di antara "terkirim" dan "ditandai SENT" (klaim macet dilepas
// setelah STALE_MIN menit → kemungkinan satu duplikat; dipilih daripada kehilangan invoice).
import { brandedEmail, callService, DeliveryError, sendEmail, type Client, type Job } from '@rave/service-kit';
import { type InvoiceDoc, type InvoiceLocale } from './invoice-doc.js';
import { invoicePdfFor, loadPremiumOrder, loadProOrder } from './invoice-pdf.js';

const BATCH = 10;
const MAX_ATTEMPTS = 6;
const STALE_MIN = 10;
const BACKOFF_S = 60;

/** Dipanggil dalam transaksi yang sama dengan penandaan pesanan PAID. Mengembalikan true bila baris baru dibuat (pertama kali). */
export async function enqueueInvoiceEmail(c: Client, e: { invoiceId: string; product: 'PREMIUM' | 'PRO'; orderId: string }): Promise<boolean> {
  const r = await c.query(`INSERT INTO invoice_emails (invoice_id, product, order_id) VALUES ($1,$2,$3) ON CONFLICT (invoice_id) DO NOTHING`, [e.invoiceId, e.product, e.orderId]);
  return (r.rowCount ?? 0) > 0;
}

type Contact = { email: string | null; display_name: string; locale: string | null; suspended: boolean };

const TEXT = {
  id: {
    subject: (n: string) => `Invoice ${n} — pembayaran diterima`,
    heading: 'Pembayaran diterima, terima kasih',
    line: (item: string, total: string, n: string) => `Pembayaran ${item} sebesar ${total} sudah kami terima. Invoice ${n} terlampir sebagai PDF.`,
    footer: 'Email ini dikirim otomatis karena Anda adalah pembayar invoice ini. Pertanyaan tagihan: balas lewat dukungan RAVE.',
  },
  en: {
    subject: (n: string) => `Invoice ${n} — payment received`,
    heading: 'Payment received, thank you',
    line: (item: string, total: string, n: string) => `We have received your payment for ${item} (${total}). Invoice ${n} is attached as a PDF.`,
    footer: 'This email was sent automatically because you paid this invoice. For billing questions, contact RAVE support.',
  },
};
const rp = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;
const line = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export function invoiceEmailMessage(doc: Pick<InvoiceDoc, 'product' | 'total' | 'number'>, l: InvoiceLocale, to: string) {
  const t = TEXT[l];
  const item = doc.product === 'PREMIUM' ? 'RAVE Premium' : 'RAVE Pro';
  const m = brandedEmail({ heading: t.heading, lines: [t.line(item, rp(doc.total), doc.number)], footer: t.footer });
  return { to, subject: line(t.subject(doc.number)), ...m, tag: 'invoice' };
}

type Row = { invoice_id: string; product: 'PREMIUM' | 'PRO'; order_id: string; attempts: number; payer_user_id: string };

/** Alamat email tidak boleh masuk last_error / log (PII): pesan galat provider kadang menyertakan penerima. */
export const maskEmails = (s: string) => s.replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, '[email]');

type JobDb = Parameters<Job['run']>[0]['db'];
type JobLog = Parameters<Job['run']>[0]['log'];

/** Proses satu baris. Kembali: 'SENT' | 'SKIPPED' (alasan); melempar → job menjadwalkan ulang/gagal. */
async function deliver(db: JobDb, log: JobLog, r: Row): Promise<{ status: 'SENT' | 'SKIPPED'; provider?: string; ref?: string; note?: string }> {
  const o = r.product === 'PREMIUM' ? await loadPremiumOrder(db, r.order_id, null) : await loadProOrder(db, r.order_id, null);
  if (!o || o.status !== 'PAID') return { status: 'SKIPPED', note: 'pesanan tidak ditemukan / belum lunas' };
  let contact: Contact;
  try {
    contact = await callService<Contact>('finance', 'iam', `/internal/users/${r.payer_user_id}/contact`);
  } catch (e: any) {
    const permanent = typeof e?.status === 'number' && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
    if (permanent) return { status: 'SKIPPED', note: 'kontak pembayar tidak tersedia' };
    throw e;
  }
  const l: InvoiceLocale = contact.locale === 'en' ? 'en' : 'id';
  // Render + simpan permanen SEKALI (di luar transaksi pembayaran), baru kirim. Berjalan juga bila email nanti dilewati,
  // agar berkas invoice tetap tersimpan untuk unduhan. Gagal render/storage/data pembeli → throw → retry dengan backoff.
  const f = await invoicePdfFor(db, r.product, o, l, { log });
  if (contact.suspended) return { status: 'SKIPPED', note: 'akun ditangguhkan' };
  if (!contact.email) return { status: 'SKIPPED', note: 'pembayar tidak punya email' };
  const msg = invoiceEmailMessage({ product: r.product, total: Number(o.total), number: f.number }, l, contact.email);
  const res = await sendEmail({ ...msg, attachments: [{ filename: f.fileName, contentType: 'application/pdf', content: f.pdf }] });
  return { status: 'SENT', provider: res.provider, ref: res.id };
}

export const invoiceEmailJob: Job = {
  name: 'invoice-email',
  everyMs: 30_000,
  async run({ db, log }) {
    await db.query(`UPDATE invoice_emails SET status='PENDING', claimed_at=NULL WHERE status='SENDING' AND claimed_at < now() - make_interval(mins => $1)`, [STALE_MIN]);
    const rows = await db.tx(async (c) => {
      const r = await c.query(
        `SELECT e.invoice_id, e.product, e.order_id, e.attempts, i.payer_user_id
           FROM invoice_emails e JOIN invoices i ON i.id = e.invoice_id
          WHERE e.status='PENDING' AND e.next_attempt_at <= now()
          ORDER BY e.created_at LIMIT ${BATCH} FOR UPDATE OF e SKIP LOCKED`,
      );
      if (r.rows.length) await c.query(`UPDATE invoice_emails SET status='SENDING', claimed_at=now() WHERE invoice_id = ANY($1::uuid[])`, [r.rows.map((x: Row) => x.invoice_id)]);
      return r.rows as Row[];
    });
    for (const r of rows) {
      try {
        const out = await deliver(db, log, r);
        await db.query(
          `UPDATE invoice_emails SET status=$2, attempts=attempts+1, claimed_at=NULL, last_error=$3, provider=$4, provider_ref=$5, sent_at = CASE WHEN $2='SENT' THEN now() END WHERE invoice_id=$1 AND status='SENDING'`,
          [r.invoice_id, out.status, out.note ?? null, out.provider ?? null, out.ref ?? null],
        );
      } catch (e: any) {
        const retry = (e instanceof DeliveryError ? e.retryable : true) && r.attempts + 1 < MAX_ATTEMPTS;
        // Pesan galat bisa memuat detail provider/renderer: dicatat ringkas, dipotong.
        const msg = maskEmails(String(e?.message ?? e)).slice(0, 300);
        log.warn({ invoice: r.invoice_id, attempt: r.attempts + 1, retry, err: msg }, 'email invoice gagal'); // tanpa alamat email (PII)
        await db.query(
          `UPDATE invoice_emails SET status=$2, attempts=attempts+1, claimed_at=NULL, last_error=$3, next_attempt_at = now() + make_interval(secs => $4) WHERE invoice_id=$1 AND status='SENDING'`,
          [r.invoice_id, retry ? 'PENDING' : 'FAILED', msg, BACKOFF_S * 2 ** r.attempts],
        );
      }
    }
  },
};
