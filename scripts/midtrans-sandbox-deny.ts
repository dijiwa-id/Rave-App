// Uji Midtrans (issue #3): kartu DENY → order tetap PENDING → bayar ulang sukses → PAID, replay ganda idempoten.
//
// Mode bawaan (keputusan 2026-12-15): REPLAY NOTIFIKASI LOKAL BERTANDA TANGAN, tanpa tunnel & tanpa jaringan.
// Skrip menyusun notifikasi HTTP berformat Midtrans (deny 202 kartu kredit, lalu capture/accept 200 + settlement dengan
// transaction_id baru pada order_id yang sama — persis urutan bila pembeli mencoba kartu lain di halaman Snap yang sama),
// menandatanganinya SHA-512(order_id + status_code + gross_amount + server_key), dan mengirimnya ke webhook lokal
// `/v1/webhooks/pg/midtrans`. Webhook asli dari Midtrans (tunnel/domain publik) = cakupan #35.
//
// Mode `SNAP=1`: alur browser asli di halaman Snap sandbox + status API sandbox (butuh kunci sandbox asli di DB uji;
// saat ini terblokir captcha Midtrans — lihat docs/verifikasi/midtrans-sandbox-deny.md; `HEADFUL=1` agar manusia
// menyelesaikan captcha).
//
// Prasyarat: stack uji terisolasi berjalan (`KEEP=1 SKIP_E2E=1 E2E_DB=rave_test_mt E2E_PORT_OFFSET=3400 npm run e2e:isolated`).
// Mode lokal: bila DB uji belum punya integrasi payment, skrip memasang integrasi `sandbox` berisi server key uji acak
// (hanya di DB rave_test*), lalu menghapusnya di akhir. Kunci TIDAK pernah dicetak.
//
//   GATEWAY=http://127.0.0.1:11480 DATABASE_URL=postgres://rave:rave@127.0.0.1:55433/rave_test_mt node --import tsx scripts/midtrans-sandbox-deny.ts
// Env opsional: SNAP=1, SHOTS_DIR (tangkapan layar Snap), CHROME (path chrome-headless-shell), HEADFUL=1.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SEED } from '@rave/domain';
import { decryptSecrets, encryptSecrets } from '../packages/service-kit/src/integrations.js';

const require = createRequire(import.meta.url);
const pg = require('pg');
const puppeteer = require('puppeteer-core');

const BASE = process.env.GATEWAY ?? 'http://127.0.0.1:8080';
const DB_URL = process.env.DATABASE_URL ?? '';
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (!/rave_test/.test(DB_URL)) throw new Error('DATABASE_URL harus menunjuk ke DB uji terisolasi (rave_test*) — menolak berjalan');
const CHROME =
  process.env.CHROME ??
  join(homedir(), '.cache/puppeteer/chrome-headless-shell/linux-157.0.8103.50/chrome-headless-shell-linux64/chrome-headless-shell');

// Kartu uji resmi Midtrans sandbox (https://docs.midtrans.com/docs/testing-payment-on-sandbox): exp bebas di masa depan, CVV 123, OTP 3DS 112233.
const CARD_DENY = '4911 1111 1111 1113'; // Visa — ditolak bank (deny)
const CARD_OK = '4811 1111 1111 1114'; // Visa — sukses 3DS

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, info?: unknown) => {
  if (ok) passed++;
  else failed++;
  console.log(`  ${ok ? 'OK  ' : 'GAGAL'} ${name}${info === undefined ? '' : ' → ' + JSON.stringify(info).slice(0, 300)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(token: string | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}, raw = false) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    body: raw ? (body as string) : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

// ---- kunci (hanya di memori) ----
const SNAP = !!process.env.SNAP;
const pool = new pg.Pool({ connectionString: DB_URL, max: 1 });
const row = (await pool.query(`SELECT provider, config, secrets_enc FROM platform.integrations WHERE kind='payment'`)).rows[0];
let installedIntegration = false;
let SK: string;
if (row) {
  if (row.config?.MIDTRANS_MODE === 'production') throw new Error('mode PRODUKSI — uji ini hanya untuk sandbox/lokal');
  if (SNAP && row.provider !== 'midtrans') throw new Error('SNAP=1 butuh integrasi payment midtrans (sandbox) di DB uji');
  SK = decryptSecrets(row.secrets_enc).MIDTRANS_SERVER_KEY;
  if (!SK) throw new Error('MIDTRANS_SERVER_KEY tidak ada di integrasi payment DB uji');
} else {
  if (SNAP) throw new Error('SNAP=1 butuh integrasi payment midtrans (sandbox) di DB uji');
  // Penyedia aktif tetap `sandbox` (checkout tidak menghubungi Midtrans), tetapi webhook Midtrans aktif dengan kunci uji acak.
  SK = `SB-Mid-server-local-${randomBytes(18).toString('base64url')}`;
  await pool.query(
    `INSERT INTO platform.integrations (kind, provider, config, secrets_enc, updated_by) VALUES ('payment','sandbox',$1,$2,'uji-midtrans-lokal')`,
    [JSON.stringify({ MIDTRANS_MODE: 'sandbox' }), encryptSecrets({ MIDTRANS_SERVER_KEY: SK })],
  );
  installedIntegration = true;
}
const basic = 'Basic ' + Buffer.from(SK + ':').toString('base64');
const sig = (o: string, sc: string, ga: string, key = SK) => createHash('sha512').update(o + sc + ga + key).digest('hex');

async function login(email: string) {
  const otp = await call(null, 'POST', '/v1/auth/otp', { channel: 'email', destination: email });
  const tok = await call(null, 'POST', '/v1/auth/token', { grant_type: 'otp', destination: email, code: otp.data?.dev_code });
  if (tok.status !== 200) throw new Error(`login gagal: ${tok.status}`);
  return tok.data.access_token as string;
}

/** Status transaksi dari Midtrans sandbox (jawaban asli, sudah bertanda tangan Midtrans). */
async function midtransStatus(orderId: string): Promise<any> {
  const r = await fetch(`https://api.sandbox.midtrans.com/v2/${orderId}/status`, { headers: { accept: 'application/json', authorization: basic } });
  return r.json();
}
/** Ringkasan aman untuk dicetak (tanpa signature / kunci). */
const brief = (s: any) => ({ status_code: s.status_code, transaction_status: s.transaction_status, fraud_status: s.fraud_status, payment_type: s.payment_type, gross_amount: s.gross_amount, status_message: s.status_message });

async function replay(n: any, label: string) {
  const r = await call(null, 'POST', '/v1/webhooks/pg/midtrans', JSON.stringify(n), { 'content-type': 'application/json' }, true);
  console.log(`    replay ${label}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  return r;
}
const orderState = async (token: string, orderId: string, invoiceId: string) => {
  const o = await call(token, 'GET', `/v1/ticketing/orders/${orderId}`);
  const i = await call(token, 'GET', `/v1/finance/invoices/${invoiceId}`);
  return { order: o.data?.status ?? o.data?.order?.status, invoice: i.data?.status };
};

// ---- browser: bayar di halaman Snap ----
async function shot(page: any, name: string) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
async function clickText(page: any, texts: string[], timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const f of page.frames()) {
      const ok = await f
        .evaluate((ts: string[]) => {
          const els = [...document.querySelectorAll('a,button,div[role=button],[class*=list] *,li,span,div')] as HTMLElement[];
          for (const t of ts) {
            const el = els.find((e) => e.children.length <= 3 && (e.innerText ?? '').trim().toLowerCase() === t.toLowerCase());
            if (el) {
              el.click();
              return true;
            }
          }
          return false;
        }, texts)
        .catch(() => false);
      if (ok) return true;
    }
    await sleep(500);
  }
  return false;
}
async function typeInto(page: any, selectors: string[], value: string) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    for (const f of page.frames()) {
      for (const sel of selectors) {
        const h = await f.$(sel).catch(() => null);
        if (h) {
          await h.click({ clickCount: 3 }).catch(() => {});
          await h.type(value.replace(/[ \/]/g, ''), { delay: 120 });
          return true;
        }
      }
    }
    await sleep(500);
  }
  return false;
}

async function payWithCard(redirectUrl: string, card: string, tag: string): Promise<string> {
  if (!existsSync(CHROME)) throw new Error('Chromium tidak ditemukan; set CHROME');
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: !process.env.HEADFUL, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 480, height: 900 });
    await page.goto(redirectUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await shot(page, `${tag}-1-snap`);
    // Snap v4: baris "Card Payment" hanya merespons klik mouse nyata (bukan el.click()) — klik di titik tengah barisnya.
    const box = await page.evaluate(() => {
      const el = [...document.querySelectorAll('*')].find((e: any) => e.children.length < 4 && /^(Card Payment|Kartu Kredit\/Debit|Pembayaran Kartu)$/i.test(e.innerText?.trim() ?? '')) as HTMLElement | undefined;
      const r = el?.getBoundingClientRect();
      return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (box) await page.mouse.click(box.x, box.y);
    await sleep(1500);
    await shot(page, `${tag}-2-kartu`);
    const okNo = await typeInto(page, ['input[autocomplete="cc-number"]', 'input[name="cardnumber"]', 'input[inputmode="numeric"]', 'input[placeholder*="1234" i]', 'input[type="tel"]'], card);
    const okExp = await typeInto(page, ['input[autocomplete="cc-exp"]', 'input[name="exp-date"]', 'input[placeholder*="MM" i]'], '12/35');
    const okCvv = await typeInto(page, ['input[autocomplete="cc-csc"]', 'input[name="cvv"]', 'input[placeholder*="123"]', 'input[placeholder*="CVV" i]'], '123');
    console.log(`    form kartu terisi: nomor=${okNo} exp=${okExp} cvv=${okCvv}`);
    await shot(page, `${tag}-3-terisi`);
    const pay = await page.evaluate(() => {
      const el = [...document.querySelectorAll('button')].find((e) => /^(pay now|bayar sekarang)$/i.test(e.innerText.trim()));
      const r = el?.getBoundingClientRect();
      return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (pay) await page.mouse.click(pay.x, pay.y);
    await sleep(5000);
    await shot(page, `${tag}-4-setelah-bayar`);
    // 3DS: password sandbox 112233
    const hasOtp = await typeInto(page, ['input[type="password"]', 'input[name="PaRes"]', 'input[type="text"]'], '112233').catch(() => false);
    if (hasOtp) {
      await clickText(page, ['OK', 'Ok', 'Submit'], 8000);
      await sleep(5000);
    }
    await shot(page, `${tag}-5-hasil`);
    const text = (await Promise.all(page.frames().map((f: any) => f.evaluate(() => document.body?.innerText ?? '').catch(() => '')))).join(' | ');
    return text.replace(/\s+/g, ' ').slice(0, 300);
  } finally {
    await browser.close();
  }
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 30000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await sleep(1500);
    v = await fn();
  }
  return v;
}

// =============================================================== alur uji
const cleanup = async () => {
  if (installedIntegration) await pool.query(`DELETE FROM platform.integrations WHERE kind='payment' AND updated_by='uji-midtrans-lokal'`);
  await pool.end();
};
if (installedIntegration) {
  console.log('▶ Integrasi uji dipasang di DB uji — tunggu cache konfigurasi finance (±15 dtk)');
  await sleep(16_000);
}

console.log(`\n▶ Siapkan order tiket (fan)  [mode ${SNAP ? 'SNAP sandbox' : 'replay lokal bertanda tangan'}]`);
const fan = await login(SEED.emails.fan);
const events = await call(null, 'GET', '/v1/ticketing/events');
let order: any = null;
outer: for (const e of events.data.data) {
  const d = await call(null, 'GET', `/v1/ticketing/events/${e.id}`);
  for (const t of d.data.ticket_types) {
    if (t.remaining < 1 || (t.sale_starts_at && new Date(t.sale_starts_at) > new Date())) continue;
    const o = await call(fan, 'POST', '/v1/ticketing/orders', { event_id: d.data.id, items: [{ ticket_type_id: t.id, quantity: 1 }] }, { 'idempotency-key': crypto.randomUUID() });
    if (o.status === 201 && o.data.invoice?.amount > 0) {
      order = o;
      break outer;
    }
  }
}
if (!order) throw new Error('tidak bisa membuat order tiket berbayar');
const orderId: string = order.data.order.id;
const invoiceId: string = order.data.invoice.id;
const amount = Number(order.data.invoice.amount);
console.log(`    order_id (Midtrans) = ${invoiceId}, nominal Rp ${amount}`);
let st = await orderState(fan, orderId, invoiceId);
check('awal: invoice PENDING', st.invoice === 'PENDING', st);

/** Notifikasi berformat Midtrans (kartu kredit), ditandatangani dengan server key. */
const gross = `${amount}.00`;
const wib = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const txDeny = crypto.randomUUID();
const txOk = crypto.randomUUID();
const note = (tx: string, ts: string, code: string, extra: Record<string, string> = {}, grossAmount = gross) => {
  const n: Record<string, string> = {
    transaction_time: wib(), transaction_status: ts, transaction_id: tx, status_code: code, payment_type: 'credit_card',
    order_id: invoiceId, merchant_id: 'G000000000', gross_amount: grossAmount, fraud_status: 'accept', currency: 'IDR',
    card_type: 'credit', bank: 'cimb', ...extra,
  };
  n.signature_key = sig(n.order_id, n.status_code, n.gross_amount);
  return n;
};

let denyNote: any;
let okNote: any;
let settleNote: any;
if (SNAP) {
  const co = await call(fan, 'POST', `/v1/finance/invoices/${invoiceId}/checkout`, {});
  check('checkout → Snap redirect_url sandbox', co.status === 200 && co.data.provider === 'midtrans' && co.data.mode === 'sandbox' && /sandbox\.midtrans\.com/.test(co.data.redirect_url ?? ''), { status: co.status, provider: co.data?.provider, mode: co.data?.mode });
  const redirect: string = co.data.redirect_url;
  console.log('\n▶ Langkah 1 — bayar dengan kartu DENY (Snap)');
  console.log('    hasil halaman:', await payWithCard(redirect, CARD_DENY, 'deny'));
  denyNote = await until(() => midtransStatus(invoiceId), (s) => s.transaction_status === 'deny', 20000);
  console.log('    status API sandbox:', JSON.stringify(brief(denyNote)));
  check('Midtrans sandbox: transaksi deny (202)', denyNote.transaction_status === 'deny' && String(denyNote.status_code) === '202', brief(denyNote));
  check('signature_key dari Midtrans cocok dengan perhitungan lokal', denyNote.signature_key === sig(denyNote.order_id, denyNote.status_code, denyNote.gross_amount));
} else {
  console.log('\n▶ Langkah 1 — notifikasi DENY (kartu 4911…1113 ditolak bank)');
  denyNote = note(txDeny, 'deny', '202', { status_message: 'Deny by Bank [CIMB] with code [05] and message [Do not honour]', masked_card: '491111-1113', channel_response_code: '05', channel_response_message: 'Do not honour' });
}
const rd = await replay(denyNote, 'deny');
check('deny bertanda tangan → 200 diabaikan (bukan akhir pembayaran)', rd.status === 200 && rd.data?.ignored === true, rd.data);
await sleep(2000);
st = await orderState(fan, orderId, invoiceId);
console.log('    status RAVE:', JSON.stringify(st));
check('deny → invoice tetap PENDING (tidak FAILED)', st.invoice === 'PENDING', st);
check('deny → order tidak batal', !/cancel|fail|expire/i.test(String(st.order)), st);
if (SNAP) {
  const sync1 = await call(fan, 'POST', `/v1/finance/invoices/${invoiceId}/sync`, {});
  check('sync (tarik status dari Midtrans) saat deny → tetap PENDING', sync1.status === 200 && sync1.data.status === 'PENDING', { status: sync1.status, inv: sync1.data?.status });
}

console.log('\n▶ Langkah 2 — bayar ulang (order_id sama) dengan kartu sukses');
if (SNAP) {
  const co2 = await call(fan, 'POST', `/v1/finance/invoices/${invoiceId}/checkout`, {});
  check('checkout ulang memakai sesi Snap yang sama', co2.status === 200, { status: co2.status });
  console.log('    hasil halaman:', await payWithCard(co2.data?.redirect_url, CARD_OK, 'ok'));
  okNote = await until(() => midtransStatus(invoiceId), (s) => ['capture', 'settlement'].includes(s.transaction_status), 30000);
  console.log('    status API sandbox:', JSON.stringify(brief(okNote)));
  check('Midtrans sandbox: transaksi sukses (capture/settlement, 200)', ['capture', 'settlement'].includes(okNote.transaction_status) && String(okNote.status_code) === '200', brief(okNote));
  check('gross_amount Midtrans = nominal invoice', Math.round(Number(okNote.gross_amount)) === amount, { midtrans: okNote.gross_amount, invoice: amount });
  settleNote = okNote;
} else {
  const ok = { status_message: 'Success, Credit Card transaction is successful', masked_card: '481111-1114', approval_code: '1765000000000', channel_response_code: '00', channel_response_message: 'Approved', eci: '05' };
  okNote = note(txOk, 'capture', '200', ok);
  settleNote = note(txOk, 'settlement', '200', { ...ok, settlement_time: wib(), status_message: 'midtrans payment notification' });
}

console.log('\n▶ Langkah 3 — notifikasi palsu ditolak (sebelum notifikasi benar dikirim)');
const bad = await replay({ ...okNote, signature_key: sig(okNote.order_id, okNote.status_code, okNote.gross_amount, SK + 'x') }, 'signature kunci salah');
check('signature kunci salah → 401', bad.status === 401, bad.status);
const tamper = await replay({ ...okNote, gross_amount: '1.00' }, 'nominal diubah, signature lama');
check('nominal dimanipulasi (signature tidak cocok) → 401', tamper.status === 401, tamper.status);
const noSig = await replay({ ...okNote, signature_key: undefined }, 'tanpa signature');
check('tanpa signature → 401', noSig.status === 401, noSig.status);
if (!SNAP) {
  // Signature sah tetapi nominal ≠ tagihan: ditolak, dan event TIDAK terkunci sebagai "sudah diproses" (transaksi DB batal).
  const wrongAmt = await replay(note(txOk, 'capture', '200', {}, `${amount - 1000}.00`), 'signature sah, nominal ≠ tagihan');
  check('nominal ≠ tagihan (signature sah) → 400', wrongAmt.status === 400, wrongAmt.status);
}
st = await orderState(fan, orderId, invoiceId);
check('setelah notifikasi palsu: masih PENDING', st.invoice === 'PENDING', st);

console.log('\n▶ Langkah 4 — notifikasi sukses bertanda tangan');
const r1 = await replay(okNote, `${okNote.transaction_status} #1`);
check('sukses → 200 & diproses (bukan duplikat)', r1.status === 200 && r1.data?.ok === true && r1.data?.duplicate === false, r1.data);
st = await until(() => orderState(fan, orderId, invoiceId), (s) => s.invoice === 'PAID' && /paid/i.test(String(s.order)), 30000);
console.log('    status RAVE:', JSON.stringify(st));
check('sukses → invoice PAID', st.invoice === 'PAID', st);
check('sukses → order PAID', /paid/i.test(String(st.order)), st);

console.log('\n▶ Langkah 5 — idempotensi');
const r2 = await replay(okNote, 'sukses #2 (duplikat)');
check('replay ganda → 200 duplicate=true', r2.status === 200 && r2.data?.duplicate === true, r2.data);
const [r3, r4] = await Promise.all([replay(okNote, 'sukses #3 paralel'), replay(okNote, 'sukses #4 paralel')]);
check('replay paralel aman (200, duplikat)', r3.status === 200 && r4.status === 200 && r3.data?.duplicate === true && r4.data?.duplicate === true, [r3.data, r4.data]);
if (settleNote !== okNote) {
  const rs = await replay(settleNote, 'settlement (transaction_id sama dengan capture)');
  check('settlement setelah capture → 200 duplicate=true', rs.status === 200 && rs.data?.duplicate === true, rs.data);
}
const lateDeny = await replay(denyNote, 'deny lama datang terlambat');
check('deny terlambat setelah PAID → 200 diabaikan', lateDeny.status === 200 && lateDeny.data?.ignored === true, lateDeny.data);
const cnt = await pool.query(
  `SELECT (SELECT count(*) FROM finance.ledger_transactions t WHERE t.reference_id = ANY($2::text[])) AS ledger_txn,
          (SELECT coalesce(sum(CASE WHEN e.side='DEBIT' THEN e.amount ELSE -e.amount END),0) FROM finance.ledger_entries e JOIN finance.ledger_transactions t ON t.id=e.txn_id WHERE t.reference_id = ANY($2::text[])) AS debit_minus_credit,
          (SELECT count(*) FROM finance.pg_webhook_events WHERE invoice_id=$1::uuid) AS pg_events`,
  [invoiceId, [invoiceId, orderId]],
);
check('ledger seimbang (debit − kredit = 0) & event PG tercatat sekali', Number(cnt.rows[0].debit_minus_credit) === 0 && Number(cnt.rows[0].pg_events) === 1, cnt.rows[0]);
if (SNAP) {
  const sync2 = await call(fan, 'POST', `/v1/finance/invoices/${invoiceId}/sync`, {});
  check('sync setelah PAID → tetap PAID', sync2.data?.status === 'PAID', sync2.data?.status);
}
st = await orderState(fan, orderId, invoiceId);
check('akhir: tetap PAID', st.invoice === 'PAID', st);
const inv = await call(fan, 'GET', `/v1/finance/invoices/${invoiceId}`);
check('invoice mencatat penyedia midtrans', inv.data?.provider === 'midtrans', inv.data?.provider);

console.log(`\n${passed} OK, ${failed} gagal  (order_id: ${invoiceId})`);
await cleanup();
process.exit(failed ? 1 : 0);
