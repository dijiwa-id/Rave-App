# Verifikasi Midtrans: deny -> tetap PENDING -> bayar ulang -> PAID (issue #3)

Keputusan user 2026-12-15: #3 diverifikasi dengan **replay notifikasi lokal bertanda tangan, tanpa tunnel**. Penerimaan
webhook asli dari server Midtrans (Payment Notification URL publik) dipindah ke **#35**.

## Cara menjalankan
```bash
source ~/.rave/env.sh
KEEP=1 SKIP_E2E=1 E2E_DB=rave_test_mt E2E_PORT_OFFSET=3400 npm run e2e:isolated   # stack uji, gateway :11480
GATEWAY=http://127.0.0.1:11480 DATABASE_URL=postgres://rave:rave@127.0.0.1:<pgport>/rave_test_mt \
  node --import tsx scripts/midtrans-sandbox-deny.ts
```
Skrip menolak berjalan bila `DATABASE_URL` bukan DB `rave_test*` atau integrasi payment bermode produksi.

## Mode bawaan: replay lokal bertanda tangan
- Bila DB uji belum punya integrasi payment, skrip memasang integrasi `sandbox` dengan server key uji acak (terenkripsi,
  hanya di DB uji; dihapus di akhir). Checkout tetap memakai penyedia sandbox, jadi tidak ada panggilan ke Midtrans.
- Notifikasi disusun dengan bentuk HTTP notification Midtrans untuk kartu kredit dan ditandatangani
  `SHA-512(order_id + status_code + gross_amount + server_key)`:
  1. `deny` (202, kartu 4911…1113 ditolak bank) → 200 `ignored`, invoice tetap **PENDING**, order tidak batal.
  2. Notifikasi palsu: kunci salah, nominal diubah dengan signature lama, tanpa signature → **401**; signature sah tetapi
     nominal ≠ tagihan → **400** dan event tidak "terbakar" (notifikasi benar sesudahnya tetap diproses).
  3. `capture`/`accept` (200, `transaction_id` baru, `order_id` sama = bayar ulang di halaman Snap yang sama) →
     invoice & order **PAID**, provider invoice `midtrans`.
  4. Idempotensi: replay ganda dan dua replay paralel → `duplicate=true`; `settlement` untuk transaksi yang sama →
     duplikat; `deny` lama yang datang terlambat → diabaikan, tetap PAID; event PG tercatat sekali, ledger seimbang.

## Mode `SNAP=1` (opsional, belum bisa otomatis)
Alur browser di halaman Snap sandbox dengan kunci sandbox asli + status API sandbox. Percobaan 2026-12-15 **terblokir
captcha Midtrans** ("Confirm you are not a robot") setelah Pay now, sehingga transaksi sandbox tidak pernah dibuat.
Captcha tidak dielakkan. Bila diperlukan, jalankan dengan `HEADFUL=1` agar manusia menyelesaikan captcha; skrip lalu
mengambil status dari API sandbox dan memutarnya ulang ke webhook lokal.

Catatan teknis Snap v4 (Des 2026): baris "Card Payment" dan tombol "Pay now" hanya merespons klik mouse nyata; input
kartu memakai masking sehingga diketik lambat (120 ms/karakter) tanpa spasi/slash. Rate limit OTP `fan@rave.id` (429)
bisa tercapai bila skrip dijalankan berkali-kali; skrip membuat satu login per eksekusi.

## Hasil
Lihat deskripsi PR #3 untuk keluaran run terakhir.
