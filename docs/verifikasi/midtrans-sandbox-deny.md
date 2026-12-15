# Verifikasi Midtrans sandbox: deny -> PENDING -> bayar ulang -> PAID (issue #3)

Status: **BELUM SELESAI - terblokir captcha Midtrans pada halaman Snap (2026-12-15)**.

## Metode
Skrip `scripts/midtrans-sandbox-deny.ts` menjalankan stack uji terisolasi (`rave_test_mt`, offset port 3200) dengan baris
`platform.integrations` kind='payment' (midtrans, sandbox) disalin terenkripsi dari DB dev. Kunci hanya didekripsi di memori
proses skrip (untuk signature replay dan Basic auth ke status API) dan tidak pernah dicetak. Tanpa tunnel publik: notifikasi
diambil dari status API sandbox lalu diputar ulang ke `/v1/webhooks/pg/midtrans` dengan `signature_key` dari Midtrans.
Webhook asli dari Midtrans = cakupan #35.

## Hasil
| Langkah | Hasil |
|---|---|
| Order tiket + invoice via API, checkout | OK: invoice PENDING, order RESERVED, `redirect_url` Snap sandbox (provider midtrans, mode sandbox) |
| Buka Snap, pilih Card Payment, isi kartu deny 4911 1111 1111 1113 | OK setelah selector disesuaikan (klik mouse nyata, ketik lambat) |
| Klik Pay now | **Diblokir**: modal "Please complete the captcha - Confirm you are not a robot" (Midtrans), transaksi tidak pernah dibuat |
| Status API sandbox untuk order_id | 404 "Transaction doesn't exist." (karena pembayaran tidak terkirim) |
| Signature salah | 401 "Signature Midtrans tidak valid" (OK) |
| Nominal dimanipulasi (signature lama) | 401 (OK) |
| Tanpa signature | 401 (OK) |
| Setelah notifikasi palsu | invoice PENDING, order RESERVED (OK) |
| Deny asli -> PENDING; bayar ulang -> PAID; replay ganda idempoten | **Belum terbukti** (butuh transaksi sandbox sungguhan) |

Screenshot: bukti captcha ada di `deny-4-setelah-bayar.png` (scratchpad sesi, tidak di-commit).

## Keputusan
Captcha adalah kontrol anti-bot Midtrans; tidak dilewati/dielakkan (sesuai aturan). Jalan lanjut yang perlu keputusan user:
1. Lakukan langkah kartu di browser oleh manusia (skrip ini tinggal mengambil status + replay; mode `HEADFUL=1` memungkinkan
   user menyelesaikan captcha sendiri), atau
2. Panggil Core API sandbox (`/v2/charge` tipe credit_card dengan token kartu uji) dari skrip, bila kebijakan Midtrans mengizinkan, atau
3. Menunggu #35 (webhook asli lewat tunnel) dan uji manual oleh user.

## Catatan teknis
- Selector Snap v4 (Des 2026): baris "Card Payment" dan tombol "Pay now" hanya merespons klik mouse nyata; input kartu
  memakai masking sehingga harus diketik lambat (120 ms/karakter) tanpa spasi/slash.
- Rate limit OTP `fan@rave.id` (429) tercapai setelah beberapa kali menjalankan skrip; skrip membuat satu login per eksekusi.
