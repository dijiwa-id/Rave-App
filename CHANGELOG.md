# Changelog

Semua perubahan penting RAVE. Format: [Keep a Changelog](https://keepachangelog.com/id/1.1.0/), versi: [SemVer](https://semver.org/lang/id/).
Bagian rilis dibuat otomatis oleh `npm run release` (docs/VERSIONING.md); tulis catatan manual di bawah **Unreleased**.

## [Unreleased]

### Chore

- **Domain final `rave.dijiwa.web.id`:** sisa rujukan domain lama `rave.danantrex.my.id` di docs (GO-LIVE-VPS, DEPLOY-NEXT, DEPLOYMENT), contoh `RAVE_STATUS_URL` di workflow uptime, dan komentar HSTS nginx diganti ke domain final (hanya teks/komentar; tanpa perubahan perilaku). HSTS tetap 30 hari tanpa `includeSubDomains`/`preload`. Nilai nyata produksi tetap lewat env.

### Fitur

- **Finance: email invoice lunas + PDF, penguatan render PDF, audit unduhan admin (#116 tahap 2):** saat invoice RAVE Premium/RAVE Pro lunas, pembayar menerima email berlampiran invoice PDF (ID/EN sesuai bahasa akun). Idempoten: antrean `invoice_emails` (PK = invoice, migrasi finance `017`) diisi dalam transaksi yang menandai pesanan PAID; job `invoice-email` (render + kirim di luar transaksi, klaim `SKIP LOCKED`, backoff, maks. 6 percobaan, `SKIPPED` bila tanpa email/akun ditangguhkan). Invoice lama tidak di-backfill; nomor & isi invoice tidak berubah. service-kit: `EmailMessage.attachments` (resend/mailgun/postmark/webhook; adapter `log` tidak mengirim; maks. 3 berkas & 8 MB). Penguatan: teks pengguna/pengaturan dibersihkan (karakter kontrol, bidi override, lebar-nol) & dibatasi panjangnya sebelum di-escape; HTML > 120 KB ditolak; booking `POST /internal/pdf/render` memakai batas waktu total 40 dtk + `page.pdf` timeout 30 dtk, galat Chromium dicatat di log tetapi ke pemanggil hanya 503 generik, PDF > 8 MB ditolak; klien finance memverifikasi `%PDF-`, batas 4 MB, galat 502/504 generik. Unduhan invoice oleh admin back office (`/v1/admin/{premium,pro}/orders/:id/invoice.pdf`) dicatat di `audit_logs` (`invoice.admin_download`: aktor, nomor, produk, pemilik, IP) sebelum berkas dikirim; kit migrasi `003` menambah indeks `audit_logs (entity_id, action)`. Belum dikerjakan (menunggu keputusan pemilik): mode penyimpanan dokumen invoice, NPWP pembeli. Tes: `finance/invoice-email.pg` (9), `invoice-render`, `invoice-doc`, `booking/routes-render`, `service-kit/messaging`.
- **IAM + Web: S&K wajib-setuju SEBELUM akun dibuat lewat login sosial (#115 A):** `accept_terms_version` opsional di `GET /v1/auth/oauth/:p/start` (query), `POST /v1/auth/oauth/:p/app` (body) dan `POST /v1/auth/oauth/google/native` (body). Saat callback/poll/native akan MEMBUAT akun baru, `legal.terms_version` terisi, dan versi tidak cocok → akun tidak dibuat: web redirect `/login?oauth_error=TERMS_REQUIRED`; poll aplikasi & native `400 { code:"TERMS_REQUIRED", terms_version }`. Versi cocok → persetujuan dicatat ke `consent_events` (channel `oauth`). Akun lama tidak terpengaruh; versi kosong = perilaku lama. Migrasi iam `024_oauth_terms` (kolom nullable di `oauth_flows` & `oauth_app_launches`). Jalur OTP kini juga membalas `400 { code:"TERMS_REQUIRED", terms_version }` (OTP tidak hangus). Web: centang S&K hanya di tab Daftar atau setelah server membalas `TERMS_REQUIRED` (OTP: centang + tombol Lanjutkan dengan kode yang sama; sosial: ulangi setelah mencentang); login biasa tanpa centang; `TermsReaccept` kini banner pemberitahuan yang bisa ditutup (localStorage per versi), bukan modal wajib. Hardening (review security): login pertama akun yang belum pernah login & belum punya persetujuan (akun bayangan undangan org) diperlakukan sebagai pendaftaran di OTP & OAuth; web memulai login sosial lewat `POST /v1/auth/oauth/:p/start` (versi S&K di body; query `accept_terms_version` di GET diabaikan); bukti persetujuan kini menyimpan `ip`, `user_agent` (dipangkas) dan channel `<web|desktop|mobile>:<otp|oauth:<provider>>` (migrasi iam `025_consent_evidence`; OTP menerima `client` opsional). Tes: `iam/oauth-terms.pg`, e2e.
- **Legal S&K Escrow & Layanan Kontrak Artis–Promotor (#115 bagian D):** gerbang 403 `TERMS_NOT_ACCEPTED` untuk aksi berbayar fan (tiket, Premium, Pro, invoice non-booking) DIHAPUS (helper `requireTermsAccepted` dihapus; pengguna lama cukup pemberitahuan). Baru: setting publik `legal.escrow_terms_version` (kosong = tidak aktif) + draf `docs/legal/KETENTUAN-ESCROW-KONTRAK.md`. Bila terisi, 422 `ESCROW_TERMS_REQUIRED` kecuali body membawa `accept_escrow_terms_version` yang sama, pada: inquiry/penawaran/terima-penawaran promotor, tanda tangan kontrak (OTP & jalur lama), checkout invoice DP/pelunasan, pembatalan pasca-kontrak, dan show-done (pemicu pencairan). Persetujuan dicatat per transaksi di `audit_logs` (append-only) satu transaksi dengan aksinya; tanpa migrasi baru. Web: kotak centang wajib di booking, kontrak, bayar escrow, batal, dan konfirmasi Show Done. Bukti persetujuan memuat objek yang disetujui (offer/fee/DP, hash dokumen kontrak, jumlah escrow, rincian denda/refund), org & peran pelaku, dan `text_sha256` naskah (setting baru `legal.escrow_terms_sha256`); checkout dicatat sekali per (invoice, pengguna, versi). Tes: `booking/escrow-terms.pg`, `finance/escrow-terms.pg`, `service-kit/escrow-terms`, `ticketing/fan-no-terms-gate.pg`, e2e.
- **Integrasi WhatsApp di dasbor Super Admin (Meta Cloud API, P1):** kind integrasi baru `whatsapp` (provider `meta` | `webhook` BSP | `log` dev) di Platform → Integrasi seperti email & pembayaran: Phone Number ID, WABA ID, nama templat OTP + bahasa (+ kode bahasa Inggris opsional), templat notifikasi opsional; rahasia terenkripsi (access token, app secret, verify token, secret HMAC BSP) tidak pernah kembali ke browser (UI hanya terisi/tidak) dan setiap ubah/reset/uji masuk riwayat & audit. `whatsappSettings()` (dasbor → env, pola email, cache ±15 dtk, tanpa restart) kini dipakai semua pengirim: OTP login, OTP kontak/KYC, notifikasi. **Uji koneksi** `POST …/integrations/whatsapp/test`: membaca nomor pengirim dari Graph API (nama tampilan, quality rating, status) dan memeriksa templat OTP `APPROVED` per bahasa; galat 401/403/404 dibedakan dwibahasa (`message`/`message_en`, token disamarkan); opsi **kirim pesan uji** ke nomor admin (maks. 5/10 menit/admin, nomor termasking, diaudit). **Webhook masuk Meta** `GET|POST /v1/webhooks/whatsapp` (gateway → notification): handshake `hub.verify_token` timing-safe, status terkirim/dibaca/gagal dengan verifikasi `X-Hub-Signature-256` (HMAC app secret atas body mentah, gagal-tertutup), disimpan idempoten & monoton di `wa_message_status` tanpa isi pesan/OTP (nomor termasking, retensi 30 hari); kegagalan asinkron menandai `deliveries` FAILED. Pengirim: nomor dinormalisasi E.164 (08xx → +628xx, tak valid = galat permanen), galat sementara (429/5xx/kode laju Graph) vs permanen dibedakan, notifikasi lewat templat Utility bila dikonfigurasi (pesan bebas hanya sah di jendela 24 jam Meta), tanpa fallback baru. Gateway: rute `/v1/webhooks/whatsapp` + kelas rate `wa` (600/mnt/IP). Web: kartu WhatsApp (ID/EN) dengan URL webhook, pembuat verify token, uji koneksi, pesan uji, ringkasan status 24 jam. Migrasi: platform `006_whatsapp_integration`, notification `006_wa_message_status`. Runbook: docs/OPERATIONS.md; kontrak: docs/API.md §8.1. Hardening (review keamanan): batas pesan uji di DB (5/10 mnt/admin, 2/jam/nomor, 20/jam global; uji koneksi 10/10 mnt; migrasi platform `007_wa_test_sends`, tujuan di-hash); handshake GET menolak parameter ganda & challenge di luar `^[\w.-]{1,200}$`; timestamp status rusak tidak menggagalkan batch; `maskSecret` hanya menampilkan akhiran bila ≥ 16 karakter (berlaku juga email/payment/social); nomor telepon di teks galat disamarkan; URL relay webhook BSP/email di produksi menolak host internal/privat (simpan + resolusi DNS saat kirim) dan secret relay kini wajib eksplisit (tidak jatuh ke `INTERNAL_SERVICE_SECRET` — **relay email webhook yang tersimpan tanpa secret harus diisi secret sebelum pengiriman berikutnya**). Tes: service-kit `whatsapp`/`messaging`/`egress`, domain `integrations-whatsapp`, notification `wa-webhook.pg`, platform `wa-test-limit.pg`, gateway `rate-class`, e2e.
- **Platform + backend: API dasbor Super Admin — ringkasan, demografi, analitik, heatmap (#120 B1+B2):** tiga endpoint baru khusus Super Admin `GET /v1/admin/platform/insights/{summary,demographics,analytics}` (kontrak `/overview` tidak berubah). Platform mengagregasi `GET /internal/insights/*` iam, playback, finance, ticketing, catalog, booking secara paralel (timeout 3 dtk, hasil sebagian → `partial`), cache memori 10 mnt per (bagian, rentang) dengan single-flight, kueri domain READ ONLY `statement_timeout` 5 dtk. Pendapatan langganan memakai definisi laporan Premium/Pro (neto PPN); GMV tiket kotor. Demografi: provinsi (kamus kota→provinsi BPS `packages/domain/src/geo-id.ts`), kota, umur & gender (dengan `fill_rate`), bahasa, metode daftar, jenis org, kota acara; ambang k=10 (sel kecil → "Lainnya", konstanta terpisah dari `K_ANONYMITY_MIN`); `heat` = titik pusat kota (kamus koordinat statis, 2 desimal, hanya ≥ k) untuk heatmap OpenStreetMap — tanpa pengumpulan GPS/IP & tanpa kolom lokasi baru. Akses demografi dicatat ke audit log. Migrasi iam `023_daily_active` (rangkuman pengguna aktif harian + indeks BRIN `refresh_tokens.created_at`; DAU/WAU/MAU 1,45 dtk → ±70 ms). Privasi: suppresi komplementer (residu/`unknown` 0 atau ≥ k, kelipatan 5; `fill_rate` null bila komplemen < k), kunci kota kanonik kamus (teks bebas tak pernah keluar), peran/jenis org/tiket per kota kecil → `null`; respons `no-store`, cache negatif 20 dtk. Uang: GMV tiket kotor (PAID+REFUNDED) − refund finance COMPLETED = neto, `ticket_service_fee`, `booking_contracted_value_snapshot`, `definitions` per KPI (basis kas, jendela geser, ACTUAL/ESTIMATED). Tes: vitest + pg per service, `platform/insights`, `geo-id`, `insights` (suppresi), e2e.
- **Legal S&K: gerbang aksi berbayar + riwayat persetujuan append-only (P0, lanjutan #102) — gerbang aksi berbayar digantikan #115 D (lihat entri S&K Escrow di atas; hanya riwayat append-only iam 022 yang tetap berlaku):** bila `legal.terms_version` terisi dan pengguna belum menyetujui versinya, order tiket, checkout Premium/Pro, dan pembayaran invoice (termasuk DP/pelunasan booking) ditolak 403 `TERMS_NOT_ACCEPTED` (helper baru `requireTermsAccepted` di service-kit, endpoint internal iam `GET /internal/users/:id/terms`, cache setuju 60 dtk, gagal tertutup bila iam mati). Versi kosong = tanpa efek. Migrasi iam `022_consent_events_append_only` (trigger menolak UPDATE/DELETE; hapus akun tidak terpengaruh). Web: galat itu membuka dialog persetujuan S&K. Tes: `iam/terms.pg`, `service-kit/terms-guard`, e2e.
- **IAM + Web: verifikasi WhatsApp di KYC jadi opsional sementara (P0):** pengaturan baru `kyc.require_phone` (grup Verifikasi (KYC), bawaan mati; hanya Super Admin dengan alasan). Mati → `phone` tidak dihitung untuk `complete`/`missing` pada pengajuan & persetujuan admin, tetap tampil sebagai opsional dan tetap bisa diverifikasi; nyala → perilaku lama. `GET /v1/me/verification` menambah `required: [...]` (aditif). IAM mencatat peringatan saat start bila produksi menyalakan `kyc.require_phone` tetapi `WHATSAPP_PROVIDER=log`. Web: baris WhatsApp berlabel "Opsional". Tanpa migrasi. Tes: `iam/kyc-phone.pg`, e2e.
- **Finance + Web: invoice PDF di riwayat tagihan RAVE Premium & RAVE Pro:** tombol **Unduh PDF** per baris riwayat (Premium: pemilik; Pro: OWNER/ADMIN/FINANCE org) + endpoint back office (`finance.view`/`billing.manage`). Isi: identitas penjual dari pengaturan Legalitas (`legal.entity_name`, `legal.npwp`, `legal.address`, `general.support_email`), pembeli, item & periode, harga/potongan/kredit prorata, DPP, PPN, total; status LUNAS (tanggal & metode bayar) / BELUM DIBAYAR / KEDALUWARSA / BATAL; bahasa ID/EN; Rupiah id-ID. Nomor stabil tanpa migrasi: `INV/PRM|PRO/<YYYYMM WIB>/<8 heks akhir ID pesanan>`. Render memakai pool Chromium booking lewat `POST /internal/pdf/render` (hanya `svc:finance`) — image finance tetap tanpa Chromium (VPS 2 GB); gateway: kelas rate limit `pdf` 20/menit. Bukan Faktur Pajak (dicetak di dokumen).
- **IAM + Web: persetujuan Syarat & Ketentuan berversi (Legal S&K bagian C):** pengaturan baru `legal.terms_version` (grup Legalitas; kosong = belum diwajibkan, isi setelah naskah disahkan advokat). Bila terisi, akun baru lewat OTP wajib mengirim `accept_terms_version` yang sama (selain itu 400; kode OTP tidak hangus, tetapi satu dari `OTP_MAX_ATTEMPTS` percobaan terpakai) dan persetujuannya dicatat ke `consent_events` (purpose `terms`, append-only, tanpa IP/UA). `GET /v1/me` menambah `terms_version`, `terms_accepted_version`, `terms_reaccept_required`; `POST /v1/me/terms/accept` untuk setuju ulang saat versi naik (idempoten). Klien desktop/mobile lama tidak diblokir (hanya flag). Web: kotak centang wajib di form masuk/daftar (target 44px, label terhubung, tautan ke /ketentuan) + dialog setuju ulang. Tanpa migrasi baru. Tes: `iam/terms.pg`, e2e.
- **Catalog: unggah poster event (purpose `event`):** `POST /v1/studio/uploads` menerima `purpose: "event"` + `org_id` wajib (anggota org PROMOTOR/VENUE; gambar .jpg/.png ≤ 8 MB, sisi pendek ≥ 600 px). Migrasi catalog `027_event_upload` (kolom `uploads.org_id`). `GET /internal/uploads/by-name/:name` untuk verifikasi service lain. Tes: `catalog/event-upload.pg`.

- **Ticketing: poster unggahan, tautan peta, validasi jendela penjualan (form event):** `poster_url` kini boleh path platform `/v1/catalog/media/<nama>` (diverifikasi ke catalog: ada, selesai, purpose `event`, milik org/pengunggah → 422 `POSTER_*`) selain URL https eksternal (http/skema lain kini ditolak). Kolom baru `events.maps_url` (migrasi ticketing `012_event_maps_url`; hanya https & host Google Maps, kosong → null) tampil di `EventSummary`/`EventDetail`. `sale_ends_at` kategori setelah `starts_at` event → 422 `SALE_AFTER_EVENT_START` dengan path field. `GET /internal/media/references` ticketing + didaftarkan di penyapu file yatim storage platform agar poster tidak terhapus. Tes: `ticketing/event-fields.pg`.
- **Ticketing: ruang tunggu penjualan tiket (#36 tahap B, ADR-0005):** untuk konser berpermintaan tinggi, pembeli mengantre dulu sebelum boleh membuat order. Mati bawaan (saklar `ticketing.waiting_room_enabled`, grup baru **Penjualan Tiket**: ambang kuota 1000, laju masuk 300/mnt, masa giliran 10 mnt); mode per event `auto`/`on`/`off` (izin `ticketing.manage`, tercatat audit) lewat `PATCH /v1/admin/ticketing/events/:id/waiting-room`. API: `POST|GET /v1/ticketing/events/:id/queue` (status `waiting|admitted|expired|sold_out|inactive|not_joined`, posisi persis ≤ 1.000 lalu estimasi dari kuantil yang dihitung job (satu baris `waiting_rooms`, tanpa cache per proses)), `EventDetail.waiting_room_active` (+ `waiting_room` untuk admin/anggota org). Gerbang di `POST /v1/ticketing/orders` → `409 WAITING_ROOM` (replay Idempotency-Key & order lanjutan selalu lolos; order gratis ikut). Urutan: bergabung sebelum penjualan dibuka diacak, sesudahnya FIFO. Antrean di Postgres (migrasi ticketing `011_waiting_room`), job `waiting-room-admit` tiap 5 dtk (`FOR UPDATE SKIP LOCKED`, laju dijaga jam). Izin masuk dibatasi sisa kuota − izin aktif yang belum membeli; join ke antrean kosong mereset jam laju; join event yang sudah dimulai → 422; event bukan PUBLISHED → 404; job retensi `waiting-room-purge` (entri kedaluwarsa/event usai > 1 hari). Tidak menyentuh ledger/escrow/invoice. Gateway: `POST …/queue` bucket `tix`, polling bucket umum. Tes: `ticketing/waiting-room.pg` (22), `domain/waiting-room-settings`, `gateway/rate-class`, e2e.

### Perbaikan

- **Stabilkan e2e & uji (tanpa perubahan perilaku produksi):** (1) pembaruan pengaturan platform di gateway/service (`startSettingsListener`) kini mencoba ulang fetch snapshot dengan backoff 0,5→8 dtk (≤10×) alih-alih menyerah setelah 3× dan menunggu polling 30 dtk, mengejar perubahan yang terjadi sebelum LISTEN aktif, dan koneksi LISTEN punya timeout — sebab 503 sesaat pada langkah e2e setelah saklar `maintenance.enabled` di-reset; e2e kini menunggu gateway benar-benar menerima tulis setelah reset. (2) Data seed memakai audio demo lokal `GET /v1/catalog/demo-audio/rave-demo-N.wav` (WAV sinus 12 dtk ≈ 188 KB, dibuat deterministik; mendukung Range) alih-alih soundhelix.com — uji pratinjau #8 tak lagi butuh internet (seed ulang menimpa `audio_url` demo; data non-seed tak disentuh). (3) `e2e:isolated` melonggarkan `security.rate_limit_otp_per_minute` ke 100 hanya di DB uji; backoff login e2e menghormati `Retry-After`. (4) Perbaikan uji pg: `egress-report`, `quiet-unsub` (panggilan antar-service di-stub — sebelumnya bergantung pada port yang tak berpendengar), `offline-plays` PARALEL (retry berbasis tenggat, bukan 50×1 ms).
- **Finance: diagnosa Midtrans lebih jujur:** uji koneksi dasbor Integrasi kini memeriksa Core API (status order acak) DAN Snap (POST body kosong ke `/snap/v1/transactions`, tidak membuat transaksi) terpisah; `ok=true` hanya bila keduanya lolos. Pesan multi-baris (Core API: OK/401/403, Snap: OK/401/403 + pesan Midtrans + saran tindakan) dan peringatan bila Client key tidak berawalan `SB-Mid-client-`/`Mid-client-`. Sebelumnya 403 `{"error":"Access denied"}` dari Snap lolos uji karena hanya status API yang dicek. `createCheckout`: 401/403 dari Snap menjadi `ProviderError` non-retryable berisi pesan Midtrans (≤300 karakter, kunci disamarkan), log `checkout payment gateway gagal` memuat `httpStatus`; respons ke pembeli tetap umum. Tes: `finance/providers`.
- **Aksesibilitas:** tombol tutup (X) Modal & Dialog kini 44×44 px; galat line-up di form Event tidak lagi dibacakan dua kali oleh pembaca layar (ringkasan galat tetap `role="alert"`).

- **Ticketing: retry order RESERVED yang sudah kedaluwarsa tidak lagi dibuatkan invoice:** jalur order lanjutan (Idempotency-Key sama) kini menolak 409 bila `reserved_until` lewat sebelum `expire-reservations` melepasnya; penempelan invoice di fase 3 juga dijaga `reserved_until > now()`. **service-kit:** cursor paginasi tak valid (negatif/pecahan/sampah) → mulai dari awal, bukan OFFSET tak valid; pencarian admin event memperlakukan `%`/`_` sebagai literal.
- **Notifikasi dua bahasa (#69):** judul/isi notifikasi tidak lagi dibekukan dalam bahasa Indonesia saat event diproses. Notifikasi menyimpan kunci template + parameter mentah (migrasi notification `005_message_templates.sql`: kolom `template`, `params` di `notifications` dan `fanout_jobs`) dan dirender saat dibaca: `GET /v1/notifications` mengikuti `Accept-Language`, email/WhatsApp mengikuti locale pengguna. Baris lama tetap memakai teks tersimpan; `title`/`body` tersimpan tetap berbahasa Indonesia (cadangan & ekspor data). Admin sengketa kini menerima satu notifikasi yang dirender per pembaca.

### Performa

- **Ticketing: order tiket tanpa menahan kunci kategori selama validasi (#36 tahap A):** kuota dicadangkan lewat `UPDATE` bersyarat (kuota + harga) sebagai langkah terakhir transaksi; batas per akun diserialkan advisory lock per akun; sisa kuota habis ditolak 409 tanpa membuka transaksi; invoice & respons memakai data dari memori (tanpa SELECT tambahan); pelepasan reservasi terurut id (cegah deadlock). p95 `POST /v1/ticketing/orders` di dev (30 pembeli): perebutan kuota 426 → 228 ms, beban umum 264 → 154 ms. Kontrak API tidak berubah. Handler order mencatat log `order.timing` (wait_pool/p1/invoice/p3). Harga, jendela jual, batas per akun & presale yang berubah di tengah checkout kini ditolak 409 (dijaga di `UPDATE` bersyarat); status event dikunci `FOR SHARE` sebelum kategori (urutan events → ticket_types, sama dengan cancel) sehingga tidak ada reservasi baru di event yang baru dibatalkan; refund melepas kuota terurut id (anti-deadlock dengan order baru); urutan galat 422 (batas akun) sebelum 409 (kuota) dipertahankan; id uuid dinormalkan huruf kecil; bentuk `order` (total/price number, reserved_until ISO) sama di semua jalur. Notifikasi: template tak dikenal tidak disimpan; subjek email dibersihkan dari CR/LF. Gateway: `POST /orders/:id/refund` tetap bucket `tix`. Tes: `ticketing/order-concurrency.pg` (18), `gateway/rate-class`, `notification/notify-guard`.

### Pengaturan

- Baru `security.rate_limit_ticket_orders_per_minute` (Super Admin → Keamanan; default 30, 5–600/menit per akun) menggantikan batas hard-coded gateway. Polling status order (GET) tidak lagi memakai bucket `tix`.

### Dokumentasi

- **docs/API.md lengkap (issue #41):** 85 rute yang sebelumnya hanya ada di kode kini tercatat di lampiran §13 (booking, catalog, finance, iam, live, notification, platform, ads, gateway, ticketing).

### Fitur
- **JWT RS256 + JWKS, tahap 1 (issue #39, expand — perilaku bawaan TIDAK berubah):** semua service kini memverifikasi token akses HS256 (legacy) **dan** RS256 (kunci dipilih lewat `kid` dari himpunan kunci publik yang dimuat lokal dari `JWT_PUBLIC_JWKS[_FILE]`/kunci privat; tanpa panggilan jaringan per request), menolak `alg` lain (`none`), `kid` tak dikenal, dan alg-confusion (HS256 tak pernah diverifikasi dengan kunci RSA). Penerbitan dikendalikan `JWT_SIGN_ALG` (bawaan `HS256`; `RS256` memakai `JWT_PRIVATE_KEY_PEM|FILE` di IAM, `kid` = thumbprint RFC 7638). Endpoint publik `GET /.well-known/jwks.json` (IAM via gateway & allowlist nginx, hanya kunci publik, cache 5 mnt). Dev/e2e: kunci RSA otomatis di `storage/dev-jwt-private.pem` (di-gitignore). Token service-to-service & refresh token & URL media bertanda tangan tidak berubah (service token tetap HS256). Runbook rotasi tanpa downtime + rollback ke HS256 di docs/DEPLOYMENT.md; preflight memperingatkan RS256 tanpa kunci; produksi gagal-tertutup bila `JWT_SIGN_ALG=RS256` tanpa kunci. **Tahap 2 (belum, butuh persetujuan):** flip penerbitan produksi ke RS256, lalu hapus penerimaan HS256 setelah ≥ 1 TTL akses (15 mnt). Tes: `service-kit/jwt-rs256` (17), nginx-routes, e2e (JWKS, alg token, alg=none).
- **Ubah nama artis dari Artist Studio:** anggota langsung org artis (OWNER/ADMIN/MEMBER) yang lolos KYC dapat mengganti nama artis di Studio → Profil. Artis belum terverifikasi langsung berlaku; artis berlencana terverifikasi menjadi pengajuan yang ditinjau admin (`qc.review`, Admin → QC → "Pengajuan nama artis"), dengan notifikasi hasil ke tim artis. Manajer/label yang mengelola artis, VIEWER/FINANCE, dan akun tanpa KYC ditolak (token kini membawa `orgs[].direct`). Slug/URL profil tidak berubah. Nama baru ikut ke booking, ticketing, dan nama org di IAM lewat `catalog.artist.upserted`; data royalti/kontrak bertanda tangan tetap memakai snapshot lama. Karakter tak terlihat (zero-width/bidi) ditolak. Migrasi catalog `026_artist_name_change`. Tes: `catalog/artist-name` (9), `catalog/artist-rename.pg` (8), web `artist-profile`, e2e.
- **booking: eskalasi sengketa tanpa putusan (issue #11, B6 — selesai):** sengketa `OPEN` yang melewati `booking.dispute_escalation_days` (default 14 hari, Super Admin → Booking) ditandai `escalated_at` oleh job `dispute-escalation` (idempoten, aman paralel), memicu event `booking.dispute.escalated`, notifikasi ke artis & promotor ("dieskalasi ke mediator RAVE, dana tetap aman"), dan audit log. **Dana tetap ditahan di escrow dan status booking tidak berubah — tidak ada refund/pencairan otomatis**; hanya putusan mediator (`POST /v1/admin/disputes/:id/resolve`) yang melepas dana. Dispute Center menampilkan umur & lencana "Dieskalasi", diurut yang dieskalasi/tertua dulu. Migrasi booking `010_dispute_escalation`. Item lain issue #11 (force majeure bukti+mediasi, AT_RISK → DP hangus, piutang denda) sudah merged sebelumnya. Tes: `booking/dispute-escalation.pg`, `notification/dispute-escalated`, e2e. **Belum:** notifikasi push ke admin ber-izin `dispute.resolve` (notification belum punya read model penerima admin; admin melihatnya di Dispute Center/KPI dashboard).

- **UU PDP: ekspor data, consent ditegakkan, riwayat consent (issue #23):** (1) `GET /v1/me/export` menghimpun data pribadi dari IAM, library, playback, notification, finance, dan ticketing (endpoint internal `/internal/users/:id/export`, helper `registerUserExport` di service-kit; tanpa rahasia; dibatasi 1× per 5 menit & tercatat di audit) — tombol "Unduh data pribadiku" di Pengaturan → Privasi; (2) riwayat consent append-only (`consent_events`, migrasi iam `021`, isi awal dari status terkini; tetap ada setelah akun dihapus sebagai bukti) lewat `GET /v1/me/consents/history`, ditampilkan di Pengaturan; pengulangan nilai yang sama tidak dicatat; (3) consent `aggregate_sharing` kini ditegakkan di playback: kota pendengar hanya dicatat bila setuju, selain itu "Tidak diketahui" (gagal tertutup bila IAM tak terjangkau; cache 60 dtk) — sebelumnya hanya `ads` yang ditegakkan. **Belum:** `marketing` (belum ada pengiriman promosi untuk digerbangkan) dan `personalization` (belum ada fitur rekomendasi per pengguna) tidak punya konsumen; saat fitur itu dibuat wajib memeriksa `/internal/users/:id/consents`. Tes: `iam/privacy.pg`, `playback/consent`, e2e (7 cek).

- **Persetujuan & undangan split (#25):** Syarat QC "semua pihak split MASTER/PUBLISHING menyetujui" tetap opsional dan **mati bawaan** untuk rilis saat ini (`catalog.qc_require_split_approval` = false; persetujuan admin RAVE di QC cukup, split tertunda tetap tercatat di audit). Super Admin dapat menyalakannya di Pengaturan Platform bila kebijakan diperketat. Mengubah split hanya mengundang ulang pihak yang baru/bagiannya berubah — persetujuan pihak lain dipertahankan (sebelumnya semua baris dihapus & semua pihak diundang ulang). Artis dapat mengirim ulang undangan per pihak (jeda 10 menit, `POST /v1/studio/splits/:id/resend`); UI Studio menampilkan "Menunggu <email>" dan tombol kirim ulang alih-alih tombol Setujui yang selalu ditolak server untuk pihak berundangan email.
- **Notifikasi (#24):** jam tenang per kategori (WIB, mendukung lewat tengah malam) kini ditegakkan worker pengiriman — email/WhatsApp ditunda sampai jendela berakhir, kategori `system` dikecualikan; tautan berhenti langganan bertanda tangan di footer email (GET konfirmasi, POST yang menjalankan; antrean kategori itu dibatalkan); kolom push disembunyikan di Pengaturan sampai ada penyedia push; kerangka email (CTA & footer) mengikuti locale pengguna. Pengaturan → Notifikasi punya kontrol jam tenang (semua kategori kecuali `system`). Terjemahan isi pesan per template menyusul (issue lanjutan).

- **booking: DP tidak dibayar → batal tuntas & tenggat bisa diatur (issue #40):** DP kedaluwarsa sudah membatalkan booking `SIGNED` (finance `invoice-expiry` → `finance.payment.failed`), tetapi tanpa `booking.cancelled`: hold escrow tertinggal `AWAITING_DP` dan `cancellation` kosong. Kini jalur itu memakai pembatal bersama `cancelUnpaid` (juga dipakai AT_RISK lewat hari-H) sehingga escrow ditutup (`REFUNDED`), alasan tercatat, dan kalender bebas. Tenggat DP menjadi pengaturan `booking.dp_due_hours` (default 72 jam, Super Admin → Booking), dipakai jatuh tempo invoice DP finance (sebelumnya 72 jam tetap; berlaku untuk invoice baru). Job `booking-timers` ditambah sebagai pengaman (DP + 1 jam toleransi) bila invoice tak ada/event macet. Timeout inquiry tanpa hold, kontrak tak ditandatangani, AT_RISK lewat hari-H, dan notifikasi giliran tanda tangan sudah ada sebelumnya. Tes: `dp-timeout.pg`.

- **ticketing: persetujuan artis sebelum dicantumkan di event (issue #12, audit go-live B3b):** `artist_ids` event kini menjadi daftar permintaan — artis yang dikelola pembuat langsung masuk, artis lain `PENDING` sampai artis/manajemen menyetujui di Studio → *Permintaan Line-up* (`/studio/lineup-requests`). Line-up publik, filter artis, dan notifikasi follower "Manggung dekatmu!" hanya untuk artis yang sudah menyetujui (event terbit memberi tahu follower artis tersetujui saja; persetujuan susulan memicu notifikasi baru, `ticketing.event.artist_approved`). Promotor melihat status menunggu/ditolak di form edit event. Migrasi ticketing `007_artist_consent` (event lama dianggap sudah disetujui). Tes: `lineup-consent.pg`.

- **live: saweran Saweria (issue #51):** artis/promotor menautkan Saweria di Studio (tautan + Stream Key terenkripsi); webhook publik `/v1/webhooks/saweria/:token` (tanda tangan timing-safe, idempotensi, ambang minimal, sensor tautan/judi/makian) menaruh alert `TIP_ALERT` di chat siaran aktif tanpa slowmode. Penonton: tombol "Sawer via Saweria" + kartu alert tersemat (15 dtk, 2× untuk ≥ Rp100.000); Studio: panel pengaturan, tes saweran, ringkasan pasca-siaran, overlay OBS `/live/overlay/:id?token=` (TTS opsional). Pengaturan Super Admin `live.saweria_*`. Migrasi live `006_saweria`; gateway: rute publik + bucket 120/menit per token; nginx allowlist `/live`. Tanpa perubahan finance. Tanda tangan webhook perlu diuji dengan callback Saweria asli (lihat docs/API.md §10.x).

### Perbaikan

- **otorisasi per peran org artis/manajemen (issue #46):** `managedArtistIds` sebelumnya hanya melihat `artistId` dan mengabaikan peran, sehingga VIEWER & FINANCE bisa menulis di Studio, booking, EPK/rate card/kalender, line-up, dan menandatangani kontrak. Kini satu matriks pusat di service-kit (`canActForArtist`/`assertActForArtist`, `managedArtistIds(u, 'read'|'write'|'sign')`): baca = semua peran; tulis = OWNER/ADMIN/MEMBER; tanda tangan = OWNER/ADMIN/MEMBER **dan** akun terverifikasi (`kyc`) untuk pihak promotor, manajemen, dan artis. `canAdminArtist` (OWNER/ADMIN) dan penarikan dana (OWNER/FINANCE) tidak dilonggarkan. Tanpa migrasi. Matriks lengkap di docs/API.md. **Dampak:** akun VIEWER/FINANCE yang sebelumnya bisa menulis kini 403; anggota (termasuk OWNER) tanpa KYC kini ditolak menandatangani sebagai artis/manajemen (promotor sudah mensyaratkan KYC). Tes: `service-kit/artist-access`, `booking/role-matrix`, `catalog/role-matrix`, e2e.
- **otorisasi sisi promotor (lanjutan #46):** promotor VIEWER/FINANCE kini hanya boleh membaca booking — inquiry/hold, offer, accept/decline, cancel, pesan, rating, dispute, dan tanda tangan ditolak 403 (OWNER/ADMIN/MEMBER tetap boleh); peran yang kurang tidak lolos lewat klaim manajemen/admin lain. `canManageArtist` kini mewajibkan argumen aksi (tanpa default). Jalur tanda tangan lama `POST /v1/booking/bookings/:id/sign` dipertahankan (masih dipakai kontrak berstatus lama) tetapi wajib lolos `canSignAs` (KYC + peran). Tes: `booking/promotor-roles`, `catalog/studio-roles`, `ticketing/lineup-roles`, e2e. **Dampak:** akun VIEWER/FINANCE org promotor yang sebelumnya bisa menulis booking kini 403.

- **akun ditangguhkan & anggota org (issue #16):** (1) penangguhan/pemulihan akun kini diterbitkan sebagai `iam.user.suspended` / `iam.user.unsuspended` (sebelumnya pemulihan tanpa event) dan dikonsumsi **finance, ticketing, booking** ke read model `suspended_users` (migrasi finance `015`, ticketing `008`, booking `009`); akun ditangguhkan langsung ditolak (403) saat menarik dana (`POST /v1/finance/payouts`), membeli tiket, membuat/menerbitkan event, dan mengirim inquiry booking — tidak menunggu token akses (≤ 15 mnt) kedaluwarsa; (2) `DELETE /v1/orgs/:id/members/:userId` (hapus anggota; OWNER tak bisa dihapus, ADMIN hanya oleh OWNER, anggota boleh keluar sendiri) mencabut refresh token anggota dan menerbitkan `iam.org.member_removed` (read model notifikasi ikut dihapus; org manajemen juga menghapus di org artis kelolaan); (3) mengganti peran anggota lewat undangan kini mencabut refresh token anggota itu agar peran baru berlaku saat login ulang. Tes: `ticketing/suspended.pg`, e2e (4 cek hapus anggota). **Belum:** UI hapus anggota di Studio/Promotor Hub; token akses yang sudah terbit tetap membawa peran lama ≤ 15 mnt.
- **audit log lintas service & IP klien asli (issue #17):** (1) viewer Back Office → Audit kini menampilkan `audit_logs` **semua** service lewat `GET /v1/admin/iam/audit-logs/all` (IAM mengumpulkan dari `GET /internal/audit-logs` tiap service; entri bertanda service, ada IP; service mati dilaporkan di `unavailable`, viewer tidak gagal total) — sebelumnya hanya schema IAM sehingga aksi uang/kontrak/pengaturan tak terlihat; (2) semua service kini memercayai `x-forwarded-for` dari peer privat/loopback saja (`trustProxy` loopback/linklocal/uniquelocal), sehingga `req.ip` di audit & rate limit = IP klien yang ditulis gateway, bukan IP gateway; klien publik tidak bisa memalsukannya. Gateway tetap memakai `TRUST_PROXY` (compose prod: loopback,uniquelocal). Tes: `iam/trust-proxy`, e2e (3 cek audit lintas service & IP). Endpoint lama `/v1/admin/iam/audit-logs` (IAM saja) tidak berubah.
- **iam: login sosial dari host yang berbeda tidak lagi gagal "Sesi masuk tidak cocok dengan browser ini":** cookie pengikat alur hanya terkirim ke host `PUBLIC_WEB_URL`, sedangkan redirect_uri provider memakai host itu — memulai dari `127.0.0.1` padahal `PUBLIC_WEB_URL=http://localhost:8088` membuat callback kehilangan cookie. `/v1/auth/oauth/:provider/start` kini mengalihkan (302) ke origin `PUBLIC_WEB_URL` bila host permintaan berbeda (alur aplikasi `?app=` tidak terpengaruh; tujuan selalu origin tetap, bukan dari header). Tes: `iam/oauth` (host kanonik).
- **nginx: Content-Security-Policy penuh kini DITEGAKKAN (issue #15):** sebelumnya hanya Report-Only. Pemindaian 13 halaman (publik, /app, /login, /premium, /press, EPK, verifikasi, dll.) dengan Chrome headless menemukan satu pelanggaran: skrip inline preload LCP/bahasa dari plugin vite. Hash skrip itu kini dihitung saat build (`infra/docker/csp-hash.cjs` → `/etc/nginx/rave-csp-hash.conf`, `map $rave_csp_inline`) dan dimasukkan ke `script-src`, sehingga tidak perlu `'unsafe-inline'`. Kebijakan: `default-src 'self'`, `script-src 'self' <hash>`, `style-src 'self' 'unsafe-inline'`, `img-src/media-src` + `https:` (CDN/objek-storage #38), `frame-src` YouTube-nocookie & Spotify, `object-src 'none'`, `form-action 'self'`, `frame-ancestors 'self'`. Login Google & checkout Midtrans adalah redirect tingkat atas (tidak tersentuh CSP). **Belum diuji dengan sesi login:** pemutaran HLS (worker blob), studio, dan alur berbayar perlu dicek manual di konsol sebelum deploy produksi; rollback = kembalikan header di `default.conf.template`.

- **booking/finance: piutang denda pembatalan artis dilunasi otomatis (issue #11, audit B6):** denda artis yang tidak tertagih penuh (saldo wallet off-air kurang) sebelumnya hanya dicatat sebagai piutang dan tidak pernah ditagih lagi. Kini setiap pencairan/dana hangus escrow booking berikutnya ke artis itu otomatis melunasi piutang (booking tertua dulu, sebesar saldo tersedia) ke wallet promotor yang dirugikan, dengan jurnal `booking.artist_penalty_recovery` (idempoten per booking × sumber). Hasil verifikasi item lain pada issue: force majeure sepihak sudah tertutup (klaim + bukti ≥ 20 karakter → sengketa, mediator memutuskan; e2e B6), manajemen yang membatalkan dari AT_RISK sudah menghanguskan DP ke artis (`SETTLEMENT_LATE`), denda artis sudah ditagih & terjurnal (lock wallet v0.5.0). Tes baru: `domain/cancellation` (matriks + kekekalan dana), `finance/penalty-recovery.pg`. Tenggat/eskalasi sengketa tanpa putusan: lihat entri Fitur #11 (eskalasi saja, tanpa putusan otomatis).
- **live: token HLS siaran bertiket terikat akun (issue #14):** token pemutaran kini memuat id akun dan ikut ditandatangani; siaran bertiket berumur 10 menit (sebelumnya 6 jam) dan pemutar web memperbaruinya sebelum habis sehingga tiket dicek ulang tiap pembaruan. Server menolak (403) token bertiket yang dipakai tanpa Bearer atau oleh akun lain — membagikan URL `index.m3u8` tidak lagi memberi akses. Siaran publik tidak berubah (token anonim 6 jam). Pemutar web mengirim Bearer pada tiap request HLS (`xhrSetup`); klien non-web (mobile/desktop) harus melakukan hal yang sama untuk siaran bertiket. Tes: `live/hls-token`.

- **SEO web (issue #27):** (1) `/robots.txt` dan `/sitemap.xml` kini nyata dari nginx (sebelumnya HTML SPA berstatus 200): robots melarang `/v1/`, `/studio`, `/promotor`, `/podcaster`, `/admin`, `/login`, `/onboarding`, `/verify/`, `/epk/`; sitemap memuat 17 halaman publik statis, host/skema mengikuti permintaan (`X-Forwarded-Proto`) sehingga ikut domain final tanpa konfigurasi — halaman dinamis (artis/event/lagu) belum didaftarkan; (2) rute di luar daftar rute router kini **404 sungguhan** dengan badan SPA (NotFound tetap tampil) — allowlist `$rave_spa_fallback` dijaga tes `routes/nginx-routes.test.ts` agar selalu sama dengan router; rute tak dikenal di dalam awalan valid (mis. `/app/entah`) masih ditangani NotFound klien (200); `/assets`, `/fonts`, `/v1` yang hilang tetap 404 polos; `Cache-Control: no-cache` kini juga pada respons error; (3) judul tab per halaman untuk `/login` dan `/premium` (`usePageTitle`, mengikuti `general.platform_name`). OG per rute tetap sisi-klien (crawler sosial tidak menjalankan JS) — hanya `/s/t/<id>` yang punya OG server.

- **klaim produk selaras fitur nyata (issue #18):** catatan di langkah "Split hak" rilis (ID/EN) yang menyebut undangan persetujuan "belum dikirim otomatis" diperbarui — undangan kini terkirim lewat email ke pihak yang diisi emailnya (pihak tanpa email dianggap pengubah dan langsung disetujui), dan rilis tidak dapat disetujui selagi ada pihak yang belum menyetujui. Klaim lain pada daftar audit (Lossless khusus Premium, presale tiket, catatan PBJT, target −14 LUFS, jadwal royalti, batas unduhan, masa undangan Duo 14 hari) diperiksa terhadap kode/pengaturan dan sudah sesuai.

- **konsistensi teks dengan pengaturan (issue #22, #21):** (1) email berlogo (`brandedEmail`: OTP, kontrak, notifikasi, undangan Duo, uji email) kini memakai `general.platform_name` di logo header dan footer bawaan; tagline "Rolliemonkie Audio Visual Experiment" hanya tampil bila namanya `RAVE`, nama kosong kembali ke `RAVE`, nama di-escape di HTML; (2) kartu paket RAVE Pro di Landing membaca `subscription.pro_price_starter_idr` & `pro_price_label_idr` — Starter (berbayar untuk artis/manajemen, keputusan produk 2026-12-05) tidak lagi tertulis "Gratis" dan Label tidak lagi "Hubungi kami" selagi harganya diisi (0 = kembali ke teks lama); kartu Starter kini menampilkan take rate Pro (artis 5% · promotor 3%) sesuai matriks fitur, bukan komisi standar 7%. Tes regresi email di `service-kit/messaging.test.ts`.

- **podcast — moderasi tidak lagi bisa dilewati:** (1) perubahan metadata acara yang **sudah tayang** (judul, penerbit, deskripsi, kategori, sampul, label eksplisit, peringatan konten, jenis) kini menunggu moderator saat `podcast.require_review` aktif — publik tetap melihat versi lama; antrean di Back Office → Moderasi Podcast → tab Acara (`POST /v1/admin/podcasts/shows/:id/changes`), kreator melihat status/alasan penolakan di Studio (migrasi catalog `024_podcast_show_moderation`). Sebelumnya kreator bisa mengganti sampul/judul/label eksplisit setelah satu episode disetujui tanpa tinjauan. (2) Keputusan episode hanya sah atas versi yang ditinjau (`expected_updated_at`, baris dikunci saat memutuskan) — kreator tak bisa menukar audio/isi setelah moderator membuka antrean lalu lolos disetujui. (3) Persetujuan memvalidasi ulang: berkas audio masih ada, embed masih diizinkan/valid, acara tidak sedang disembunyikan. (4) Kontrol ganda: moderator (termasuk Super Admin) tidak boleh menyetujui konten milik akun/organisasinya sendiri. (5) Sampul acara/episode harus gambar yang diunggah sendiri lewat Podcaster (URL luar & berkas orang lain ditolak, karena isinya bisa diganti setelah moderasi). Tes: `podcast-moderation.pg`.

- **stabilitas & performa (pemindaian menyeluruh):** (1) indeks baru — `tickets(order_id)` & `scan_attempts(event_id) WHERE NOT ok` (ticketing `006`), `pg_webhook_events(invoice_id,status,received_at)` & `invoices(due_at) WHERE status='PENDING'` (finance `014`). (2) playback: job `sessions-purge` (sesi > 45 hari, per batch) — tabel `sessions` sebelumnya tumbuh tanpa batas. (3) ads `ads-retention` & live `live-viewers-cleanup` dihapus per batch (satu DELETE besar bisa terus di-rollback oleh `statement_timeout`). (4) notification: gagal sementara membaca kontak iam (timeout/5xx) kini dijadwalkan ulang dengan backoff, bukan SKIPPED permanen; hanya 4xx yang permanen. (5) playback consumer `library.track.liked`: hanya 404 yang diabaikan, galat sementara dilempar agar bus mencoba ulang. (6) catalog `scheduled-releases`: satu rilis bermasalah tidak lagi menghentikan rilis terjadwal lain. (7) platform "bersihkan file yatim" kini juga memeriksa kreatif iklan (ads) dan foto berita (platform) lewat `/internal/media/references` — sebelumnya bisa menghapus berkas yang masih dipakai.

- **royalti — audit & integritas data:** (1) `compute`/`approve`/`reopen`/`publish` periode dan pelepasan cadangan kini dicatat di `audit_logs` (pelaku, IP, ringkasan angka); `reopen` menyimpan pelaku & jumlah pembukaan di periode (migrasi finance `013_royalty_audit`) dan tampil di Back Office. (2) Pendapatan Premium per pendengar kini dari **DPP pesanan lunas** (historis, Duo dibagi pemilik/anggota via iam `/internal/royalty/duo`), bukan keanggotaan saat dihitung; tanpa tagihan jatuh ke estimasi lama dengan penanda `source = estimate` & anomali; selisih angka manual > 2% ditandai. (3) Anti-fraud: batas baru `streaming.fraud_max_same_track_per_day` (default 50) — stream berulang lagu sama per pendengar per hari tidak dibayar (dihitung saat baca, jalur tulis tidak berubah; analitik tetap lengkap); anomali merinci alasan pengecualian & akun teratas untuk ditinjau. Tes: `royalty-audit.pg`, `royalty-repeat.pg`, domain `premiumRevenueFromOrders`.

### Fitur

- **audio — efisiensi bandwidth & storage (analisa: docs/ANALISA-AUDIO-PIPELINE.md):** (1) **Loudness EBU R128** kini benar-benar diukur saat transcoding (`ffmpeg ebur128`, tersimpan di `uploads.audio_meta.loudness`); `loudness_gain_db` yang dikirim playback dihitung dari pengukuran dengan target `transcoding.loudness_target_lufs` & batas `transcoding.true_peak_dbtp` (non-destruktif, ReplayGain-style; sebelumnya selalu 0 untuk unggahan nyata). (2) **QC teknis master** (`audio_meta.qc`, pengaturan `transcoding.qc_enabled`): deteksi Hi-Res palsu (upsample), 24-bit yang sebenarnya 16-bit, jejak sumber lossy, true peak melewati 0 dBTP — **tidak pernah menolak master**; resolusi *efektif* dipakai kebijakan rendisi sehingga FLAC tidak disimpan/dikirim pada resolusi semu (master hi-res palsu tidak dipakai ulang; dibuat 16/44,1) dan artis melihat catatannya di Studio. Backfill otomatis untuk upload lama (1 per 2 menit). (3) **Default plafon lossless `16_44`** (sebelumnya `24_96`): Hi-Res 24/96 ≈ 3× bandwidth & storage per jam dengar; pengaturan yang sudah disimpan Super Admin tidak berubah. Reduksi 24→16 bit memakai dither segitiga. (4) **Laporan Streaming** (Super Admin): estimasi egress 30 hari total, per pendengar, porsi Lossless, dan tabel per kualitas — dasar memantau biaya delivery. (5) Pembersihan otomatis berkas `.part` sisa encode (> 6 jam). Tanpa migrasi (data di `audio_meta` jsonb). Tes: `audio-qc` (domain & ffmpeg asli), `transcode-qc.pg`, `egress-report.pg`.

- **langganan Premium (B2C, backend):** paket Individu, Pelajar & Duo **prabayar per periode** (bulanan / tahunan dengan diskon `subscription.yearly_discount_pct` = 17%), di balik `subscription.enabled` (default tetap **mati**; Super Admin tetap bisa mencoba). Checkout `POST /v1/premium/checkout` (Idempotency-Key, satu pesanan menunggu per pengguna, batas bayar `subscription.checkout_hours`) → invoice `SUBSCRIPTION` → Midtrans Snap / sandbox lewat endpoint invoice yang sama → jurnal **DPP `revenue:subscription:premium` + utang PPN `liability:tax:ppn_out`** (harga termasuk PPN; tarif `finance.subscription_ppn_pct`, sama dengan DPP pool royalti, dibekukan per tagihan) → event `finance.premium.paid` → iam memperpanjang masa dari max(sekarang, akhir masa berjalan) dan menerbitkan `iam.user.member_changed` (kini juga untuk aktivasi/perpanjangan; payload aditif `source`, `paidUntil`, reason `SUBSCRIPTION|TRIAL|GRACE|ENDED|DUO_*`). Tagihan yang sudah diganti/dibatalkan lalu dibayar → dana dikembalikan penuh. Ganti paket di tengah periode **berlaku di periode berikutnya** (tanpa prorata). Job finance `premium-lifecycle`: tagihan perpanjangan + pengingat (in-app + email) `subscription.renewal_reminder_days` sebelum akhir periode, masa tenggang `subscription.grace_days`, lalu kembali Gratis; "hentikan/lanjutkan perpanjangan". Masa coba sekali per akun & per email/nomor (`subscription.trial_days`). Verifikasi pelajar (bukti terenkripsi, dihapus setelah diputuskan; antrean admin izin baru **`membership.verify`**, berlaku `subscription.student_verify_months`; perpanjangan Pelajar tanpa verifikasi berlaku **ditahan**, bukan dialihkan ke harga Individu). Duo: undang 1 email, terima/tolak, cabut, keluar; anggota mengikuti masa pemilik dan ikut turun. Back office: daftar langganan, detail pengguna, pendapatan per periode (kas & diakui), laporan Super Admin `GET /v1/admin/reports/premium` (MRR, aktif per paket, churn, konversi coba → bayar). Pemberian manual Super Admin tetap jalan (`member_source = ADMIN`) dan menghentikan perpanjangan berbayar. Penanda "Disiapkan" dihapus dari `subscription.enabled/grace_days/renewal_reminder_days`. Kontrak lengkap: docs/API.md §6c. Migrasi: finance `012_premium`, iam `020_premium` (docs/OPERATIONS.md §5.4).
- **langganan Premium (B2C, web):** halaman `/premium` mengikuti `subscription.enabled` — mati tetap waitlist; aktif menampilkan toggle **bulanan/tahunan** (harga, setara per bulan & hemat tahunan dari `GET /v1/premium/plans`), tombol per paket sesuai kelayakan (paket kamu / ganti mulai periode depan / verifikasi pelajar / diblokir + alasan), **masa coba** sekali per akun, dan **checkout** (Idempotency-Key tetap per dialog) → bayar invoice (Midtrans Snap atau sandbox) → menunggu aktivasi → status sukses; tamu diarahkan login lalu kembali ke paket pilihannya. **Pengaturan → Langganan**: status (aktif, berhenti di akhir periode, masa tenggang dengan tombol bayar tagihan perpanjangan, masa coba, anggota Duo, pemberian tim RAVE), batalkan ganti paket terjadwal, hentikan/lanjutkan perpanjangan (dialog konfirmasi), riwayat tagihan dengan tombol bayar; **verifikasi pelajar** (unggah JPG/PNG/PDF ≤ 2 MB dengan validasi di klien, status & alasan penolakan, batalkan); **Duo** (undang email, batalkan undangan, cabut anggota; penerima terima/tolak — disorot dari tautan `?duo=` — atau keluar). Notifikasi Premium (`/premium`, `/premium?duo=`) membuka Pengaturan → Langganan. **Back Office**: `/admin/premium` (MRR, aktif, tenggang, churn, pendapatan 30 hari, filter status/paket, pendapatan per periode kas & diakui), `/admin/premium/students` (antrean `membership.verify`, penampil bukti aman berbasis blob URL, setujui / tolak dengan alasan), tab **Premium** di `/admin/users/:id` (keanggotaan & sumber, masa coba, pelajar + cabut verifikasi, Duo, riwayat tagihan); Pengaturan Layanan → **Langganan Premium** kini siap (laporan `GET /v1/admin/reports/premium`, pengaturan diskon tahunan & batas bayar checkout tampil). FAQ verifikasi pelajar disesuaikan dengan alur nyata (unggah bukti, bukan email kampus). Kamus baru `premium` (ID/EN).
- **unduhan offline (P-7, backend):** fondasi unduhan offline Premium di balik saklar `download.enabled` (default **mati**) — pengaturan grup baru `download` (rollout per ID akun, paket, batas per perangkat, TTL lisensi 30 hari, cek ulang 72 jam, 60 lisensi baru/jam, podcast, kualitas AAC 160); perangkat `GET/POST/DELETE /v1/me/devices` (kunci publik ECDH P-256, batas `subscription.download_devices`); izin `offline_allowed` per lagu/episode di Studio; artefak AAC terenkripsi `RAVEOFL1` dibuat lazy oleh antrean konkurensi 1 di catalog; lisensi bertanda tangan Ed25519 `POST/GET/DELETE /v1/offline/licenses`, `POST /v1/offline/recheck`, `GET /v1/offline/pubkey`; pencabutan otomatis saat Premium berakhir, perangkat dicabut, atau rilis ditarik/izin dimatikan. Migrasi: iam `015_devices`, catalog `020_offline`, playback `005_offline`. Env opsional `OFFLINE_KEY` (default diturunkan dari `KYC_KEY`). Perlindungan lisensi, **bukan DRM penuh** — lihat docs/adr/0004-unduhan-offline.md & docs/API.md §12.

- **unduhan offline (P-7 T6):** laporan putar offline `POST /v1/events/offline-plays` (batch ≤ 200, idempoten per `(device_id, seq)`, respons per putar `accepted`/`duplicate`/`rejected(reason)`). Validasi lisensi milik pengguna+perangkat+konten, jendela `started_at` (terbit … kedaluwarsa/dicabut, perangkat dicabut, skew 5 menit, umur maks `download.report_max_age_days` = 35 hari — pengaturan baru), `played_ms` dipangkas ke durasi, tanpa tumpang tindih per perangkat, ≤ 24 jam per hari WIB. Yang lolos memakai logika qualified stream yang sama dengan jalur online (fraudCheck, ambang, agregat sumber `offline`, event `playback.stream.qualified` dengan `source: "offline"`); tetap diterima walau `download.enabled` mati. Batch diserialkan per pengguna (advisory lock) dalam satu transaksi + outbox. Migrasi playback `006_offline_plays` (aditif: `qualified_streams.origin/played_at`, `offline_plays.reported_played_ms/qualified_at`, indeks). Endpoint internal catalog `POST /internal/playback/meta`. Rute gateway baru (dilayani saat pemeliharaan). Perubahan jalur online: hitungan fraud `RATE_LIMIT` memakai waktu dengar (identik untuk data online).
- **unduhan offline (P-7, laporan):** laporan Super Admin `GET /v1/admin/reports/downloads` (Pengaturan Layanan → Unduhan → tab Laporan) — playback mengagregasi lisensi & putar offline + statistik perangkat iam + artefak catalog (endpoint internal baru `/internal/reports/downloads` di iam & catalog, hanya token service). KPI perangkat, lisensi per status/alasan cabut, artefak, putar offline diterima/ditolak/qualified, permintaan menunggu; tren lisensi baru 14 hari; 10 konten paling banyak diunduh. Kontrak `ServiceReport` mendapat field opsional `extra_series`/`extra_tables` (aditif: putar diterima per hari, artefak gagal terbaru). Hulu gagal → KPI `null`, bukan 5xx. Migrasi indeks: playback `008_offline_report`, catalog `022_offline_report`, iam `017_device_report` (tabel P-7 kecil, aman di transaksi migrasi).
- **royalti (P-7 T7):** stream dari unduhan offline dihitung setara stream Premium online (user-centric/pro-rata, hitungan yang sama). Periode royalti untuk putar offline ditentukan saat laporan **diterima** — periode yang sudah ditutup tidak dibuka ulang (ADR-0004 §Putar offline & royalti). `/internal/royalty/streams` menambahkan `offline: { streams, listeners, played_before_period }` dan draf periode memuat anomali info `OFFLINE_STREAMS`.
- **ops:** monitor produksi terjadwal & alert email (#2). `rave-monitor.timer` (systemd, tiap 5 mnt, non-root, `MemoryMax=256M`) dipasang dengan `sudo scripts/install-monitor.sh install` (idempoten, `--dry-run`; juga `scripts/prod.sh monitor-install|monitor-test|monitor-status`). Kanal alert baru **email** — SMTP (mis. Gmail App Password, jalan sebelum vendor email platform #28) atau Resend — di samping webhook (format Slack/Discord/Telegram otomatis). Subjek `[RAVE ALERT]`/`[RAVE PULIH]`/`[RAVE UJI]`, secret disamarkan dari log. Anti-spam: WARN dikonfirmasi `ALERT_WARN_CONFIRM_RUNS` putaran, CRITICAL langsung. `--channels`, heartbeat opsional `MONITOR_HEARTBEAT_URL`. Uptime eksternal `.github/workflows/uptime.yml` (variable `RAVE_STATUS_URL`; workflow gagal → email GitHub; alert opsional saat turun/pulih). Runbook: docs/OPERATIONS.md §2.

### Perbaikan

- **iam (bug-hunt #2):** daftar Podcaster (`POST /v1/orgs` dengan `type: "CREATOR"`) tidak lagi 400 — validasi IAM hanya menerima ARTIST/MANAGEMENT/LABEL/PROMOTOR padahal skema DB, pengaturan `podcast.creator_org_types`/`live.allowed_org_types`, dan tab admin "Kreator" mendukung CREATOR & VENUE. Daftar jenis org kini satu sumber `ORG_TYPES` (+ `isOrgType`) di `@rave/domain`; tipe `OrgType` diturunkan darinya. Tanpa migrasi.
- **service-kit (bug-hunt #3):** berita berjudul panjang tidak lagi 414 saat dibuka — slug otomatis s.d. 120 karakter melebihi batas parameter path bawaan Fastify (100). Semua service kini memakai `routerOptions.maxParamLength = MAX_PARAM_LENGTH` (300, diekspor `@rave/service-kit`, juga dipakai `testApp`). Slug lama yang panjang langsung bisa dibuka tanpa migrasi; batas slug berita tetap 120. Gateway meneruskan lewat rute wildcard (tidak terkena batas ini).
- **booking (bug-hunt #4):** rider EPK kini divalidasi ketat (`services/booking/src/rider.ts`) sesuai bentuk editor Studio — `backline`/`input_list` berupa daftar objek, `riser`/`foh_console` daftar string, angka non-negatif; `PUT /v1/booking/artists/:id/epk` dengan `backline: "…"` dll → 400. Data lama yang tersimpan dinormalisasi saat dibaca (`GET …/epk` dan rider fallback kontrak): string → daftar, angka teks → angka, bentuk rusak dibuang, sehingga Studio/EPK publik tidak lagi gagal render. Tanpa migrasi.
- **library (bug-hunt #5):** penulisan library kini divalidasi ke katalog — `POST /v1/library/playlists/:id/items` untuk lagu yang tidak ada/tidak tayang (DRAFT, REJECTED, TAKEN_DOWN) → 422; `PUT /v1/library/likes/:trackId` → 404; `PUT /v1/library/follows/:artistId` (artis tak ada) → 404; `PUT /v1/library/releases/:releaseId` (rilis tidak tayang) → 404. Memakai endpoint katalog yang ada (`/v1/catalog/tracks?ids=` batch 100 + cache hidrasi 60 dtk, `/v1/catalog/releases?ids=`, `/internal/artists/:id`); like/follow/simpan yang sudah ada tetap idempoten tanpa panggilan katalog; validasi di luar transaksi; katalog tak terjangkau → 502/504 (fail closed, tidak menyimpan). Tambah lagu editorial (batch) memakai validasi yang sama. Tanpa migrasi; data lama tidak diubah.
- **royalti (bug-hunt #7):** royalti lagu yang ditahan (split belum disetujui `SPLIT_PENDING`, registri hak kosong `NO_RIGHTS`, pihak tanpa penerima `NO_PAYEE`) kini memberi sinyal ke artis. Saat periode terbit, finance menerbitkan event baru `finance.royalty.held` `{ period, orgId, count, total, tracks[≤20] }` sekali per org artis per periode (di transaksi penerbitan; tahanan periode lama tidak diumumkan ulang) dan notification mengirim notifikasi "Royalti N lagu ditahan — <bulan>" ke anggota org (idempoten per event) dengan tautan `/studio/royalty`. `GET /v1/royalty/statements/:period` mendapat field aditif `held_tracks: { track_id, title, total, held_reason, released_in }[]`; `GET /v1/royalty/statements` sudah memuat `held_tracks` + `summary.held`. Perhitungan & jurnal royalti tidak berubah. Tanpa migrasi.
- **validasi nama (bug-hunt #8):** nama yang hanya berisi spasi tidak lagi diterima — input di-trim lalu dicek panjang minimum: `display_name` di `PATCH /v1/me`, nama org `POST /v1/orgs`, nama waitlist (iam); judul event, nama venue, nama tier tiket (ticketing); nama acara inquiry & nama penanda tangan kontrak (booking). Anggota EPK dengan nama kosong/spasi dibuang (nama & peran di-trim). Nama playlist, rilis/lagu, podcast, live, dan kategori sudah di-trim sebelumnya. Data lama tidak diubah; tanpa migrasi.
- **booking (bug-hunt #9):** promotor yang membatalkan/menolak booking sebelum kontrak ditandatangani (`POST /v1/booking/bookings/:id/cancel` atau `/decline` pada INQUIRY/NEGOTIATING/AGREED/CONTRACT_SENT) kini tercatat dengan status baru **`WITHDRAWN`** ("Ditarik Promotor"), bukan `DECLINED` ("Ditolak") yang kini khusus pihak artis/manajemen. State machine: `→ WITHDRAWN` hanya aktor promotor, `→ DECLINED` sebelum kontrak hanya manajemen. `WITHDRAWN` terminal, melepas slot kalender (HOLD_2 naik), dihitung "lost" di insight Pro dan bukan booking aktif di statistik; notifikasi status memakai label baru. Tanpa dana/escrow sebelum kontrak sehingga finance tidak terdampak (tidak ada `booking.cancelled`). Kolom `bookings.status` tanpa CHECK → tanpa migrasi; booking lama tetap `DECLINED`. **Klien perlu label & warna untuk `WITHDRAWN`.**
- **ticketing (bug-hunt #12):** tiket gratis kini bisa dipesan (sebelumnya 422 walau event/kategori Rp 0 bisa dibuat & dipublikasikan). Order dengan total Rp 0 langsung `PAID` dalam transaksi reservasi: kuota berpindah ke terjual, tiket terbit, event `ticketing.order.paid` (`amount: 0`, notifikasi "gratis"), respons disimpan untuk replay `Idempotency-Key`; respons `POST /v1/ticketing/orders` berisi `invoice: null`. Tanpa invoice/payment gateway dan **tanpa jurnal ledger** (tidak ada uang berpindah — jurnal nol tidak dibuat). Kuota & batas per akun (`max_per_account`) berlaku sama seperti tiket berbayar. Refund/pembatalan event untuk order gratis selesai lokal (`refund.status = COMPLETED`, Rp 0, tiket dibatalkan, kuota kembali) tanpa `ticketing.order.refund_requested` ke finance. Penerbitan tiket dipusatkan di `issueTickets` (dipakai juga jalur pembayaran sukses). Tanpa migrasi.
- **web (bug-hunt data dummy):** EPK (editor Studio, pratinjau, EPK publik) tidak lagi crash bila rider berisi string — helper `lib/rider.ts` menormalkan rider (string → [string], non-array → [], kunci tak dikenal dipertahankan saat disimpan). Nama artis panjang tidak terpotong di header halaman artis (header min-height, ukuran judul menyesuaikan panjang nama, `text-wrap: balance`, line-clamp + tooltip). Royalti yang ditahan karena split belum disetujui (`SPLIT_PENDING`) kini terlihat di Royalti (badge per lagu + tautan langsung ke split lagu di halaman rilis), di kartu lagu halaman rilis, dan di Dasbor Studio. Check-in event milik org lain/tidak ada menampilkan state jelas, scanner dimatikan, polling statistik berhenti. Label sumbu-x grafik (Analitik/Royalti) disebar merata tanpa tumpang tindih di 1440 & 390 px. Tiket harga 0 tampil "Gratis" dan order bertotal 0 / langsung `PAID` tidak pernah membuka pembayaran (langsung ke Tiket Saya). Label status booking `WITHDRAWN` ("Ditarik promotor") dan label generik untuk status tak dikenal. Tanpa perubahan kontrak API.
- **ops:** `prod:smoke` kini memeriksa fitur v0.5.0 (#6) — mengambil ID lagu tayang dari `/v1/catalog/home`, lalu meminta `/s/t/<id>` (HTML + `og:image`), `og.jpg` (`image/jpeg`) dan `/v1/version` dalam **satu koneksi** curl (`num_connects` = 0) sehingga regresi keepalive nginx 2026-11-21 (`/v1` → 400 setelah `/s/t/`, diperbaiki `81f552b`) membuat smoke gagal; varian sampul `?w=320` harus `image/webp`; `/downloads/manifest.json` harus 200 + JSON valid. Katalog tanpa lagu/sampul upload → WARN, bukan gagal. Env opsional `SMOKE_URL` untuk menjalankan smoke ke URL lain (mis. domain publik). Tetap bash + curl (+ node host atau di container gateway untuk JSON).
- **deps (#9):** perbarui dependensi rentan, `npm audit --omit=dev` bersih — `zod` 3.25 → 4.6.7 (`@rave/service-kit`) dan `puppeteer-core` 24.43.1 → 25.19.0 (`@rave/booking`; ikut memperbarui `chromium-bidi`/`@puppeteer/browsers` dan melepas rantai proxy/FTP/zip yang tidak dipakai). Penyesuaian Zod 4: `z.record()` kini selalu dengan skema kunci; skema PATCH memakai helper baru `patchOf()` di service-kit karena `.partial()` Zod 4 mengisi nilai `.default()` — tanpa itu PATCH sebagian (event, podcast/episode, kategori, berita, sesi live, rilis/lagu, playlist, editorial) akan menimpa field yang tidak dikirim dengan nilai default. Pesan galat validasi bawaan Zod berubah teks (mis. "Required" → "Invalid input: expected string, received undefined"); struktur respons 400 tetap. Puppeteer 25 butuh Node ≥ 22.12 (image memakai 22.23.5). Tanpa migrasi.
- **unduhan offline (P-7, review keamanan):** `OFFLINE_KEY` kosong (`OFFLINE_KEY=` di env_file) tidak lagi menghasilkan kunci offline yang bisa dihitung publik — di produksi service menolak start bila `OFFLINE_KEY` ada tetapi kosong/< 32 karakter/sama dengan secret lain, tanpa OFFLINE_KEY/KYC_KEY tidak pernah jatuh ke JWT secret, dan `prod-preflight` memeriksanya. Permintaan lisensi yang menunggu artefak (202) kini dihitung ke kuota per jam & dibatasi `download.pending_per_user`; antrean artefak global dibatasi `download.queue_max` (503 `queue_full` + `Retry-After`). Hanya OWNER/ADMIN org artis yang bisa mengubah `offline_allowed` (VIEWER/FINANCE 403). Tangguhkan/hapus akun mencabut semua lisensi (event baru `iam.user.suspended`, `iam.user.deleted`; data perangkat dikosongkan saat akun dihapus). Pendaftaran perangkat wajib berhak unduhan, dibatasi `download.devices_per_day`, dan kunci yang baru dicabut diblokir `download.device_reregister_block_days`. Watermark pencabutan mencegah lisensi terbit bersamaan dengan pencabutan. Job artefak tahan klaim ganda; kunci segel berganti → artefak dibangun ulang (bukan 500). Recheck dibatasi `download.recheck_per_minute` dan mengembalikan `unchanged` (aditif). `/internal/offline/key` & `/internal/offline/entitlement` hanya token service. Galat hulu tak terpetakan → 502 `upstream_error`. `download.tiers` berbahaya & minimal 1 paket. Kode Problem baru: `queue_full`, `device_rate_limited`, `upstream_error`. Migrasi: iam `016_device_guards`, catalog `021_offline_key_id`, playback `007_offline_guards`. Langkah pra-deploy indeks `qualified_user_played_idx`: docs/OPERATIONS.md §5.
- **iam (P-7, review keamanan M3):** anggota org MANAGEMENT tidak lagi otomatis mendapat klaim `ADMIN` di setiap org ARTIST yang dikelola. Peran efektif kini mengikuti peran di manajemen: OWNER/ADMIN → `ADMIN`, MEMBER → `MEMBER`, FINANCE/VIEWER → `VIEWER` (FINANCE tidak diturunkan sebagai FINANCE agar tidak membuka penarikan dana wallet artis). Beberapa org manajemen mengelola artis yang sama → peran tertinggi; keanggotaan langsung di org artis tetap dipakai dan hanya dinaikkan bila VIEWER/MEMBER (OWNER/FINANCE langsung tidak pernah ditimpa). Dampak: VIEWER/FINANCE/MEMBER manajemen kehilangan aksi OWNER/ADMIN org artis (mis. `offline_allowed`, RAVE Pro, hapus show podcast, batalkan event); VIEWER/FINANCE manajemen juga kehilangan aksi MEMBER (buat/ubah podcast, event, sesi live). Kerja Studio/booking lewat `managedArtistIds` tidak berubah. Klaim lama di JWT tetap berlaku sampai token akses diperbarui (≤ 15 menit). Payload `iam.org.member_added` untuk jalur manajemen kini membawa peran efektif (informasional). Tanpa migrasi.
- **unduhan offline (P-7, review keamanan putar offline):** laporan `POST /v1/events/offline-plays` diperketat. fraudCheck `RATE_LIMIT` untuk putar offline dihitung **dua arah** (jendela 1 jam mana pun yang memuat waktu dengar) — putar yang dikirim berurutan waktu menurun tidak lagi lolos batas per jam; urutan menaik identik dengan sebelumnya, jalur online tidak berubah hasilnya. Tumpang tindih & batas 24 jam/hari WIB kini **per akun** (semua perangkat), bukan per perangkat. Batch diserialkan dengan kunci *try*: batch lain akun sedang diproses → `429 rate_limited` + `Retry-After: 5` seketika (tidak lagi menahan koneksi pool); ember laju baru per akun `download.report_per_minute` (pengaturan baru, default 30). Jalur online mengambil kunci pengguna yang sama saat mencatat qualified stream. Akun ditangguhkan/dihapus → `403 account_suspended` untuk seluruh batch (tidak disimpan; bisa dikirim ulang). Alasan tolak baru `after_membership` (putar sejak `member_until` saat Premium tidak aktif). Penolakan tersimpan dibatasi 1000/perangkat/hari dan dibersihkan job baru `offline-plays-purge` setelah max(31, `download.report_max_age_days` + 1) hari. Galat iam/catalog dipetakan sama dengan `/v1/offline/*` (`502 upstream_error`). Migrasi playback `009_offline_plays_user_guards` (indeks saja).
- **unduhan offline (P-7, S1):** masa Premium yang berakhir alami kini diumumkan iam — job baru `member-expiry` (tiap 10 menit, berbatch, idempoten, aman multi-replika) menerbitkan `iam.user.member_changed` sekali per masa untuk akun berbayar dengan `member_until` yang sudah lewat, sehingga playback mencabut lisensi offline (`MEMBERSHIP`) tanpa menunggu recheck klien. Payload aditif `reason: "EXPIRED" | "ADMIN"` (jalur Super Admin = `ADMIN`; `EXPIRED` mengirim `premium: false`). Saat deploy pertama, semua akun yang masanya sudah lewat diumumkan sekali. Migrasi iam `018_member_expiry` (kolom nullable + indeks parsial).
- **unduhan offline (P-7, S2):** `PATCH /v1/studio/tracks/:id` dengan body campuran pada rilis draf/ditolak (mis. `{ title, offline_allowed: false }`) kini melewati jalur `offline_allowed` yang sama dengan body murni — audit `track.offline_allowed` dan event `catalog.offline.revoked` saat dimatikan — dan seluruh perubahan disimpan dalam satu transaksi. Sebelumnya `offline_allowed` ditulis tanpa audit & tanpa pencabutan. Tanpa migrasi.
- **unduhan offline (P-7, review akhir):** fraudCheck `LOOP_31S` untuk putar offline kini **dua arah** (5 stream qualified terdekat di tiap sisi waktu dengar, `loopPatternExceeded` di `@rave/domain/offline-plays`) — pola loop 31 detik yang dikirim per batch berurutan waktu menurun terdeteksi sama banyak dengan urutan menaik; urutan menaik & jalur online tidak berubah. Retensi baris putar offline REJECTED kini max(31, `download.report_max_age_days` + 1) hari (tidak lebih pendek dari jendela laporan admin 30 hari). Laporan Super Admin Unduhan menyanitasi galat artefak (path/nama berkas/URL internal → `…`, maks 160 karakter). Tanpa migrasi.
- **stabilitas & performa (audit 2026-11-30):** web — motion tidak lagi di-modulepreload di setiap halaman (entry −~50 KB gz); kamus EN yang gagal dimuat bisa dicoba ulang; listener pemulihan posisi lama dicabut saat lagu berganti (lagu baru tidak lompat ke posisi lama); repeat-one + logout saat iklan tidak lagi galat; iklan audio macet ±8 dtk lanjut sebagai kartu bertimer (player tidak terkunci); `api()` batas waktu 30 dtk → ApiError 504 (kecuali unggahan/raw/keepalive); QR tiket diambil ulang saat tab kembali fokus; refresh token HLS live tidak beruntun; editor lirik tidak render ulang 60×/dtk. Backend — konsumen bus menguras antrean > 200 event tanpa menunggu poll 10 dtk; baris push (belum ada penyedia) di-SKIPPED massal agar tidak menahan email/WA; proxy media `fx=1` dibatalkan saat klien putus & batas header 10 dtk; transcode: batas per rendisi ≤ 30 mnt dan klaim ulang job macet setelah 2 jam (tidak di-encode ganda); prune bus/outbox bertahap per 10k baris; koneksi VACUUM yang gagal RESET dibuang dari pool. Migrasi indeks: iam `019_refresh_tokens_indexes`, catalog `023_home_sort_indexes`, live `005_streams_active_keys_idx` (docs/OPERATIONS.md §5.2).
- **dev:** `./rave start` mendeteksi port yang dipegang proses di luar WSL (bind sungguhan, bukan hanya `ss`); `./rave stop` ikut menghentikan sesi dev-all yatim dari sesi lama; Vite `strictPort` (tidak pindah diam-diam ke 5174). Tes siklus hidup PDF booking hermetis (tidak bergantung Chromium di mesin).
- **docker/produksi:** base image dipin versi patch + digest (Node 22.23.5, nginx-unprivileged 1.27.5, Postgres 16.16, Caddy 2.8.4); CI tidak lagi mendorong `:latest`; service & web `read_only` + `cap_drop: ALL` dengan tmpfs khusus (`/tmp`, booking `/home/node`, web `/etc/nginx/conf.d`); batas CPU/memori/pids + `mem_reservation` untuk semua container termasuk Postgres, web, Caddy, rclone, redpanda; healthcheck Caddy; web menunggu gateway healthy; `.dockerignore`/`.gitignore` diperketat. Ringkasan: docs/DEPLOYMENT.md §Hardening container.
- **live:** beban ffmpeg & polling siaran dikurangi (#7). Interval watchdog (3 dtk) dan hitung penonton (5 dtk) kini pengaturan platform `live.watchdog_interval_seconds` (default 3, 1–30 dtk) dan `live.viewers_flush_seconds` (default 5, 2–60 dtk) yang berlaku tanpa restart (job service-kit menerima `everyMs` berupa fungsi, dibaca ulang tiap putaran); heartbeat instance tetap 5 dtk karena terikat jendela hidup 15 dtk antar-replika. Transcoder HLS **menyalin audio** (`-c:a copy`) bila header audio FLV publisher RTMP = AAC (OBS/Larix/kanal demo) — sebelumnya selalu encode ulang; selain AAC atau header tak tiba dalam 1,5 dtk → encode AAC 128k seperti sebelumnya, dan salin yang gagal cepat otomatis beralih ke encode. `StreamHealth` mendapat field aditif `audio: "copy"|"encode"|null`. Render ffmpeg gambar demo `/v1/catalog/demo-art` lewat antrean terbatas (env opsional `DEMO_ART_CONCURRENCY` default 1, `DEMO_ART_QUEUE_MAX` default 64; penuh → 503 + `Retry-After`). Tanpa migrasi.
- **booking:** Chromium untuk PDF kontrak di-recycle, ditutup saat idle/shutdown, dan render dibatasi konkurensinya (#4). Browser yang crash/terputus otomatis diganti. Env baru (opsional): `CONTRACT_PDF_MAX_RENDERS` (default 25), `CONTRACT_PDF_IDLE_MS` (default 60000), `CONTRACT_PDF_CONCURRENCY` (default 2) — lihat docs/generated-contract.md.
- **playback:** tabel `play_events` (log putar mentah start/progress tiap 15 dtk/complete/skip) tidak lagi tumbuh tanpa batas (#5). Job baru `play-events-retention` (tiap 10 menit, batch 5000 baris × maks 20 putaran menyusuri PK dari ujung terlama) meringkas baris lama ke agregat harian `play_events_daily` (tanggal WIB × lagu/episode × jenis event: jumlah event & Σ `played_ms`; view bulanan `play_events_monthly` per periode royalti) lalu menghapusnya dalam satu statement — tepat sekali, idempoten. Batas hapus = min(akhir periode royalti tertutup terakhir, now() − `streaming.play_events_retention_days`) (pengaturan baru, default & minimum 90 hari); periode terbuka tidak pernah disentuh, dan sebelum ada periode yang diterbitkan tidak ada yang dihapus. Periode tertutup diketahui dari event baru `finance.royalty.period_published` (`closedThrough` = periode terbit terakhir tanpa periode DRAFT/APPROVED sebelumnya), diterbitkan finance saat periode royalti terbit. Royalti (`qualified_streams`), analitik (`agg_*`) dan `sessions` tidak berubah. Migrasi playback `010_play_events_retention` (tabel baru kecil, tanpa indeks di `play_events`).

## [0.5.0] — 2026-11-21

### Fitur

- bagikan lagu ke Instagram/X/Facebook, unduhan aplikasi, performa LCP & satu loader (9399021)
- **web:** piringan hitam vintage hyperrealistic — tekstur alur, debu, baret, patina & label kertas tua (backup desain lama di design-backup/) (2e42bc3)
- **berita:** back office Ruang Berita & halaman /berita dari API (9c7a06b)

### Perbaikan

- **nginx:** kutip regex lokasi /s/t/ (kurung kurawal {36} membuat nginx gagal start) (4bc8e77)
- **go-live:** audit e2e — konfigurasi gagal-tertutup, perbaikan alur bisnis, PPN & penalti pembatalan jadi pengaturan Keuangan (a6c863d)
- **berita:** cerita utama unik hanya di antara artikel tayang, slug dinormalkan, pencarian ber-debounce (fb5d83d)
- **web:** area konten dasbor B2B jadi wadah posisi (relative) agar elemen absolut tidak memanjangkan halaman (149a760)

### Lain-lain

- **downloads:** installer RAVE Desktop 0.4.2 & APK Android 0.3.2 terbaru untuk tombol unduh (efeb97c)

### Catatan rilis

### Fitur

- **berita:** Back Office → Konten → **Ruang Berita** (`/admin/news`, izin baru `news.publish`, default peran Editorial). Artikel dwibahasa ID/EN dengan editor blok (paragraf, subjudul, kutipan; tempel beberapa paragraf otomatis dipecah), foto utama 16:9 (unggah `purpose: news`), slug otomatis, cerita utama, pratinjau sesuai tampilan publik, terbitkan sekarang / jadwalkan / batalkan terbit / arsipkan / hapus — semua tercatat di audit log
- **web:** halaman publik `/berita` dan `/berita/:slug` kini membaca artikel dari service Platform (`GET /v1/platform/news`), dengan jumlah per kategori, kerangka muat, keadaan kosong/galat, dan versi bahasa Inggris (fallback ke Indonesia)

- **bagikan:** tombol bagikan lagu ke Instagram Story (kartu 1080×1920), X, dan Facebook di player, panel Sedang Diputar, setiap baris lagu, dan halaman lagu — web, desktop, mobile; `GET/POST /v1/catalog/tracks/:id/share`, halaman Open Graph `/s/t/:id` dengan gambar pratinjau 1200×630 berlogo RAVE asli (kartu Instagram Story juga memakai logo asli), Super Admin → Pengaturan Layanan → **Bagikan ke Medsos** (saklar per platform, teks & tagar) + laporan
- **unduhan:** folder `downloads/` (installer Windows + APK Android, `npm run apps:publish`) disajikan di `/downloads/`; menu unduh di header player, halaman `/unduh`, Landing & footer
- **keuangan:** PPN langganan (`finance.subscription_ppn_pct`) & kompensasi pembatalan artis (`finance.artist_cancel_penalty_pct`, dibekukan per kontrak) jadi pengaturan Super Admin → Keuangan
- **desain:** piringan hitam vintage hyperrealistic (web, desktop, mobile) + loader boot tunggal

### Perbaikan

- **go-live:** konfigurasi produksi gagal-tertutup (`PUBLIC_WEB_URL` wajib, saklar dev keuangan ditolak), Midtrans `deny` tidak membatalkan order, kunci wallet denda artis, batas tiket per akun, akses chat siaran bertiket, validasi event iklan
- **performa:** varian gambar WebP `?w=` dari ffmpeg + cache, preload gambar hero per rute, satu loader (LCP 4G lambat: /berita 8,1→4,7 dtk, /login 9,4→3,8 dtk)

### Catatan deploy

**Wajib baca `docs/DEPLOY-NEXT.md`** — `rave.danantrex.my.id` masih v0.3.1 (ketinggalan v0.4.0–v0.4.2 + semua di atas). Migrasi baru: platform `005_news_featured`, catalog `019_track_shares`; `PUBLIC_WEB_URL` wajib; folder `./downloads` harus ada di server; image gateway, web, catalog wajib dibangun ulang.

## [0.4.2] — 2026-11-21

### Perbaikan

- **service-kit:** muat pengaturan platform sebelum menerima permintaan (6a1a6b3)

### Catatan rilis

### Perbaikan

- **service-kit:** pengaturan platform dimuat sebelum service menerima permintaan (coba ulang ±20 dtk bila platform belum siap) — sebelumnya beberapa detik setelah restart/deploy service melayani nilai bawaan registri, mis. saklar penjualan RAVE Pro yang dimatikan Super Admin terbaca menyala

## [0.4.1] — 2026-11-21

### Fitur

- **iam:** login Google native untuk aplikasi mobile (Credential Manager Android) (067c2ea)

### Perbaikan

- **gateway:** CORS mengizinkan origin aplikasi RAVE Desktop (Tauri) (d11d4eb)

### Catatan rilis

### Perbaikan

- **gateway:** CORS produksi kini selalu mengizinkan origin aplikasi RAVE Desktop (`tauri://localhost`, `http(s)://tauri.localhost`) selain origin web — sebelumnya preflight dari aplikasi desktop dijawab tanpa `Access-Control-Allow-Origin` sehingga API & stream ber-`crossOrigin` (equalizer/spektrum) diblokir. Dapat dimatikan dengan `CORS_APP_ORIGINS=0`.

### Fitur

- **iam:** login Google native untuk aplikasi mobile — `POST /v1/auth/oauth/google/native {id_token}` memverifikasi ID token Credential Manager Android (tanda tangan JWKS Google di-cache, aud = Client ID web, iss, exp) lalu memakai alur akun & 2FA yang sama; `GET /v1/auth/oauth/providers` kini menyertakan `google_client_id` (publik) sebagai `serverClientId` aplikasi

## [0.4.0] — 2026-11-21

### Fitur

- **royalty:** royalti streaming bulanan + Laporan Penggunaan Musik LMKN (BRD §4.3, §7.5, REQ-ROY-02..04) (c4df5ee)
- **pro:** RAVE Pro — langganan B2B organisasi (BRD §4.1, REQ-PAY-03) (8544424)
- **iam:** verifikasi akun (badge Verified) sekaligus KYC identitas (NIK) + OTP email/WhatsApp (1964adb)

### Catatan rilis

### Fitur

- **royalty:** Royalti streaming bulanan (BRD §4.3, §7.5, REQ-ROY-02..04): periode bulan WIB, atribusi pendapatan Premium (DPP prorata) & iklan (per impresi) ke pendengar, UCPS hybrid / pro-rata, split MASTER/PUBLISHING per lagu (ditahan sampai split disetujui, dilepas otomatis), pihak belum terdaftar diklaim saat mendaftar, cadangan koreksi + pelepasan otomatis, PPh & ambang terutang (dibawa, tidak hangus), kontrol ganda hitung/setujui, terbit otomatis tgl statement, jurnal ledger & wallet sumber royalti, anomali untuk review Finance, ekspor rincian, Laporan Penggunaan Musik LMKN (.xlsx template resmi PP 56/2021 terisi otomatis) & log CSV untuk unggah massal SILM; Studio → Royalti (statement per lagu/sumber/kota, CSV, cetak), Back Office → Royalti (meja kerja periode); izin baru `royalty.manage`
- **pro:** RAVE Pro — langganan B2B organisasi (BRD §4.1, REQ-PAY-03): paket Starter/Pro/Label bulanan & tahunan, checkout lewat invoice SUBSCRIPTION (sandbox/Midtrans), PPN keluaran terpisah di ledger, upgrade prorata, downgrade terjadwal, berhenti/lanjutkan, tagihan perpanjangan otomatis, masa tenggang & kedaluwarsa
- **booking:** take rate Pro per booking (promotor 3%, artis 5% bila org artis/manajemennya Pro), dikunci di kontrak; Insight Pro (konversi, GMV, pipeline, waktu ke kontrak, kota, kategori, roster, mitra) + ekspor CSV
- **iam:** status Pro di profil org (`/v1/me`), batas roster multi-roster per paket, pencarian org Back Office
- **web:** halaman RAVE Pro & Insight Pro di Artist Studio dan Promotor Hub, rincian tarif Pro di booking, Back Office → RAVE Pro (MRR, paket komplimen, pencabutan), layanan RAVE Pro di Super Admin siap dipakai

## [0.3.1] — 2026-11-21

### Fitur

- **web:** tata letak seragam halaman bergabung Promotor, Artis & Podcaster (120dc76)
- **iam:** verifikasi 2 langkah (2FA) wajib setelah login + kode pemulihan (6cffc65)
- **iam:** masuk dengan aplikasi authenticator (TOTP, RFC 6238) (93ba4d1)
- **landing:** popup kota bergantian di Audience Match, kolase Join the next dengan kaset berwarna, walkman & turntable (e3cc84f)
- Podcaster, Back Office editorial & podcast, kebijakan iklan tier Gratis/anonim, unggah berkas iklan (450f0ef)
- **library:** API editor playlist editorial untuk Back Office (izin library.curate) (60ad393)
- **iam:** login sosial Google/Facebook/Apple untuk web, desktop & mobile (9ebcc16)
- spektrum per lagu, player web dirombak, kebijakan kualitas & Studio rilis baru (768f8fd)
- **demo:** snapshot data demo dari DB dev + skrip export/import (a738396)
- **ops:** deploy VPS kecil tanpa build di server (scripts/vps.sh) (b232756)
- **web:** sistem tombol seragam, Kategori Jelajahi baru, tema gelap stabil (13af416)
- **catalog:** taksonomi genre bersama — 79 genre kekinian global & Indonesia (b1033dc)

### Perbaikan

- **iam:** onboarding hanya untuk login pertama (75eab8d)
- **platform:** cek kesehatan gateway via GATEWAY_URL, bukan 127.0.0.1 (d5d3d22)
- **onboarding:** artis favorit boleh dilewati saat katalog kosong (81028f3)
- **ads:** promosi internal tanpa frequency cap agar iklan setiap lagu tetap tayang; tunggu event complete sebelum jeda (663e8d5)
- **ops:** vps.sh — arsip storage lewat stdout, skrip remote sebagai berkas (b6691c4)
- **catalog:** sinkronkan taksonomi genre saat boot (produksi tanpa seed) (8ff65ce)
- **stability:** galat input Postgres jadi 4xx, timeout upstream gateway (e27baf3)

### Performa

- **web:** font di-host sendiri (woff2 latin & latin-ext) (0d5bad9)
- **live:** kanal demo dari loop pra-render tanpa encode ulang (8f96b0a)

### Lain-lain

- bersihkan dead code (import, parameter, export & komponen tak terpakai) (9c4071e)

### Catatan rilis

### Diperbaiki
- **Iklan "setiap lagu" tier Gratis berhenti setelah beberapa lagu**: promosi internal RAVE kini tidak terkena frequency
  cap harian (dirotasi: yang paling jarang tampil ke pendengar hari itu), sehingga slot iklan tetap terisi setelah
  kampanye berbayar mencapai batas 3×/hari. Klien web menunggu event `complete` terkirim (maks 2 dtk) sebelum meminta
  jeda iklan agar lagu sudah tercatat.

### Fitur
- **Tier Gratis: tidak bisa menggeser lagu** (pengaturan publik baru `streaming.free_seek_enabled`, default mati): di web,
  desktop & mobile, slider progres hanya tampilan (ikon kunci + toast "Geser lagu khusus Premium"); pintasan keyboard,
  media session/layar kunci, dan ketuk lirik juga diabaikan. "Sebelumnya" tidak mengulang lagu dari awal — langsung ke
  lagu sebelumnya. Pemulihan stream internal tetap berjalan.
- **Iklan setelah setiap lagu untuk tier Gratis**: default kebijakan iklan diubah — masa bebas harian 0, jeda waktu 0
  menit (min. kini 0), 1 lagu antar-jeda, 1 iklan per jeda, batas 20 iklan/jam (maks 30). Tetap bisa diatur Super Admin.
- **Iklan untuk pengguna anonim** (`ads.anonymous_enabled`, default aktif; migrasi ads `003_anonymous_impressions`):
  setelah pratinjau 30 detik berakhir, pengguna yang belum masuk menerima satu iklan (penargetan kontekstual saja) lalu
  lanjut ke pratinjau berikutnya; impresi anonim dilaporkan tanpa login.
- **Super Admin → Iklan: unggah audio & gambar iklan dari komputer** (purpose upload baru `ad`, migrasi catalog
  `016_ad_upload`, izin `ads.manage`): audio MP3/AAC/OGG/Opus ≤ 8 MB dan ≤ `ads.max_audio_seconds`, diputar apa adanya
  (tanpa transcoding) dan disajikan publik (`<id>.ad.<ext>`, bukan master berhak cipta); gambar JPG/PNG ≥ 300 px
  (saran 16:9). Kampanye kini menerima berkas unggahan selain tautan HTTPS.
- **Formulir kampanye iklan dirombak**: 4 langkah bernomor (Pengiklan · Format & pesan · Media · Jadwal & target), kartu
  pilihan format, penghitung karakter, ubin media dengan pratinjau gambar/pemutar audio, footer tetap dengan ringkasan
  galat; responsif (mobile: satu kolom, pratinjau di bawah, tombol selebar layar).
- **Back Office → Konten → Playlist Editorial** (`/admin/editorial`, izin `library.curate`): daftar draf/tayang dengan
  urutan beranda (naik/turun), buat playlist, ubah judul/deskripsi/tag, unggah sampul atau kembali ke sampul otomatis,
  tayangkan/jadikan draf, hapus, tambah lagu sekaligus dari pencarian katalog, pindah & hapus lagu.
- **Podcaster** (`services/catalog/src/podcasts.ts`, migrasi catalog `015_podcaster`): kreator membuat acara podcast/audio
  fiksi & episode dari **Artist Studio → Podcast** atau **Podcaster Studio** (`/podcaster`, akun Kreator baru tanpa profil
  artis). Episode bisa **unggah audio** (purpose `podcast`: batas tersendiri, tanpa standar master lagu & tanpa transcoding)
  atau **embed iframe dari platform lain** (Spotify, YouTube, Apple Podcasts, SoundCloud, Spotify for Creators) — hanya URL
  embed kanonik yang disimpan, dirender sebagai iframe ber-sandbox, tidak dihitung stream. Draf → tinjauan → tayang;
  katalog publik & pemutar hanya melihat episode tayang dari acara aktif.
- **Back Office → Konten → Moderasi Podcast** (`/admin/podcasts`, izin baru `podcast.moderate` untuk Content QC &
  Editorial): antrean tinjauan dengan pratinjau audio/embed, setujui/tolak beralasan, sembunyikan episode/acara.
- **Pengaturan baru**: grup **Podcaster** (penerbitan kreator, jenis akun, tinjauan wajib, audio fiksi, batas acara &
  durasi, episode Premium, embed + daftar platform), grup **Upload** (kunci upload `storage.*` dipindah ke sini + audio
  episode maks, kuota per akun, batas harian, resolusi artwork/sampul minimum), dan **Live Streaming** (jenis akun yang
  boleh siaran, siaran terbuka per akun, siaran bertiket, panjang chat) — semuanya ditegakkan di backend.
- **Editor playlist editorial (API Back Office)** (`services/library/src/editorial.ts`, izin baru `library.curate`
  untuk Super Admin & peran Editorial): `/v1/admin/library/playlists` — daftar (termasuk draf), buat (default draf),
  ubah judul/deskripsi/sampul/tag, tayang/draf, hapus, urutan tampil di beranda, tambah lagu sekaligus (duplikat
  dilewati, lagu tak tersedia ditolak). Hapus/pindah lagu memakai endpoint playlist biasa. Draf tidak tampil di
  beranda; semua perubahan tercatat di audit log. Migrasi library `005_editorial_publish`.
- **Tema dipindah ke Pengaturan (web):** tombol cepat Gelap/Terang di header aplikasi dengar dihapus untuk pengguna
  yang masuk — tema dipilih di **Pengaturan → Tampilan** (Gelap / Terang / Ikuti sistem, tersinkron ke akun).
  Tamu (tanpa akses Pengaturan) tetap mendapat tombol cepat di header.
- **Login sosial: Google, Facebook & Apple** (`services/iam/src/oauth.ts`) — alur authorization code di server
  (state sekali pakai, PKCE + nonce untuk Google, client secret ES256 untuk Apple, cookie pengikat browser melawan
  login-CSRF). Callback mengalihkan ke `/login?oauth_code=…`, lalu web menukar kode sekali pakai 60 dtk lewat
  `POST /v1/auth/token` (`grant_type=oauth_code`), jadi token tidak pernah muncul di URL. Akun ditautkan lewat email terverifikasi; akun baru
  juga mendapat identitas email (bisa masuk via OTP). Kredensial diatur di **Super Admin → Integrasi → Login
  sosial** (terenkripsi, lengkap dengan Redirect URI siap salin; cadangan env `GOOGLE_CLIENT_ID`, …). Halaman Masuk
  hanya menampilkan tombol provider yang aktif. Provider **Simulasi (dev)** untuk menguji alur tanpa pihak ketiga
  (khusus development). Migrasi iam `008_oauth`, platform `003_social_integration`, iam `009_oauth_app`.
  **Aplikasi desktop & mobile** memakai alur bergaya device flow: `POST /v1/auth/oauth/:provider/app` → browser sistem
  (halaman konfirmasi dengan kode pencocokan, mencegah tautan masuk kiriman orang lain) → polling
  `POST /v1/auth/oauth/poll` (428 menunggu · 200 token sekali ambil · 410 kedaluwarsa); tanpa deep link/perubahan native.
- **Karaoke: kolom lirik bergulir mulus** (`components/fan/LyricScroller.tsx`) — pita lirik digeser satu transform GPU
  sehingga baris aktif meluncur ke tengah (bukan potongan antar-baris) dan berwarna mustard solid (tanpa sapuan/masking); baris lain lebih kecil (72%) & blur bertahap
  sesuai jarak dengan tunda bergelombang. Klik baris mana pun untuk lompat; roda/seret untuk menjelajah, kembali
  mengikuti lagu otomatis setelah 4 dtk atau lewat tombol "Ikuti lirik". Tepi atas/bawah memudar; hover hanya aktif
  saat mouse bergerak; gerak dikurangi → tanpa transisi/blur.
- **Panggung karaoke lebih bersih:** orbit, garis gelombang titik & cincin denyut dihapus (gradien & overlay titik halus
  dipertahankan); piringan hitam realistis kini jelas, menyembul sebagian dari tepi kanan & berputar pelan (14 dtk/putaran).
  Logo + "KARAOKE" dan lirik tepat di tengah (tracking diimbangi); tombol keluar disederhanakan jadi ikon X (Esc tetap).
- **Karaoke: spektrum EQ asli** — panggung karaoke kini memakai spektrum yang mengikuti lagu (sama dengan LCD pemutar &
  desktop), menggantikan equalizer dekoratif.
- **Kaset realistis di "pita masih kosong"** (`components/fan/Cassette.tsx`): kaset SVG berproporsi asli — cangkang
  plastik asap bertekstur, sekrup Phillips, label kertas pita ungu RAVE + sisi A, jendela kaca dengan gulungan pita &
  hub bergigi, area head bawah; gulungan berputar pelan saat di-hover (gerak dikurangi → diam).
- **Artist Studio: wizard rilis baru** (`pages/studio/NewRelease.tsx`) — 6 langkah (Info → Lagu → Artwork → Lirik →
  Split → Tinjau) dengan validasi per langkah, daftar periksa sebelum kirim, dan draf tersimpan otomatis per artis
  (dilanjutkan saat kembali ke halaman).
- **Studio: dek unggah master** (`components/studio/upload-deck.tsx`) — antrean 2 unggahan sekaligus, progres byte nyata
  (XHR), tahap pemeriksaan server, polling status transcoding, batal & coba lagi.
- **Studio: meja kerja lirik** (`components/studio/lyrics-workbench.tsx`, `lib/lrc.ts` + tes) — teks biasa ↔ LRC
  tersinkron, impor .lrc/.txt, ketuk waktu sambil memutar pratinjau (Enter/Spasi), geser ±100 ms, validasi per baris
  (cermin aturan server), pratinjau ala pemutar. Format simpan tidak berubah.

## [0.3.0] — 2026-11-13

### Fitur

- **web:** sidebar Back Office per area sidebar Back Office per divisi & jenis layanan jenis layanan, pengaturan per layanan (530005a)
- **admin:** laporan per sub-layanan (KPI, tren 14 hari, tabel) (b38489e)
- **catalog:** kelola kategori Jelajahi dari Back Office + izin Kurasi katalog (f29e676)
- **contract:** Tahap 3 — templat spk-v2, PDF Puppeteer, QR, hash, storage privat, verifikasi publik (eb95613)
- **contract:** fondasi Generated Contract — state machine kontrak, termin/pajak/split, skema berversi, dokumen asumsi (c4aeb0e)
- **platform:** fondasi Super Admin — registri pengaturan, klien settings, stats internal, retry dead letter, kontrak API §9 (160f765)
- platform GEMA — 8 microservice, gateway, web (landing, fan app, studio, promotor hub, back office) (eb6c91b)
- **domain:** katalog seed deterministik (5bbad14)

### Perbaikan

- **domain:** ekspor modul contract dari index (cfe6fba)
- scripts sebagai ES module (ba0d0ce)

### Lain-lain

- sertakan seluruh perubahan kerja lokal (live, ads, platform, web, pengaturan kontrak) (968ad36)
- fondasi monorepo GEMA (service-kit, domain, gateway, notification, web shell) (0470811)

## [0.2.0] — 2026-11-13

### Fitur

- **web:** mode karaoke — lockup logo RAVE + KARAOKE, grafis orbit planet (84b6270)
- **catalog:** persetujuan rilis fase awal cukup admin RAVE / Super Admin (b1c14de)
- **iam:** jenis member per akun diatur Super Admin; dev: Super Admin bebas batas OTP (a068296)
- **studio:** edit rilis lewat QC, pengaturan lirik; audit kebersihan & performa (201378d)
- batch 2 go-live, profil artis, sampul & kurasi artwork, dev auto-reload (b2d9746)
- kesiapan go-live — integrasi email & Midtrans, kontrol payout, backup off-site, monitoring (6967ca8)
- audio multi-format + HQ/Lossless khusus Premium, sampul playlist, audit stabilitas (bf5a54c)
- **contract:** Tahap 3 — templat spk-v2, PDF Puppeteer, QR, hash, storage privat, verifikasi publik (27a2ee3)
- **contract:** fondasi Generated Contract — state machine kontrak, termin/pajak/split, skema berversi, dokumen asumsi (ce2746b)
- **platform:** fondasi Super Admin — registri pengaturan, klien settings, stats internal, retry dead letter, kontrak API §9 (766140f)
- platform GEMA — 8 microservice, gateway, web (landing, fan app, studio, promotor hub, back office) (496aa6b)
- **domain:** katalog seed deterministik (2277964)

### Perbaikan

- **go-live:** batch 1 — hak admin, master audio, refund booking, payout, KYC, kontrak, force majeure (ca1e07e)
- **domain:** ekspor modul contract dari index (f90e67f)
- scripts sebagai ES module (8888e99)

### Performa

- bus & job berbasis sinyal, image produksi JavaScript, healthcheck ringan, batas sumber daya (91915aa)

### Dokumentasi

- audit go-live ulang terhadap BRD/TDD v3.0 (34012c0)

### Lain-lain

- **dev:** ./rave demo — backend demo stabil untuk aplikasi desktop & mobile (6c7266c)
- sertakan seluruh perubahan kerja lokal (live, ads, platform, web, pengaturan kontrak) (62ebf75)
- fondasi monorepo GEMA (service-kit, domain, gateway, notification, web shell) (514c486)

### Catatan rilis

- Rebranding penuh GEMA → RAVE di kode, konfigurasi, skrip, dan dokumen (paket `@rave/*`, env `RAVE_*`, DB `rave`).
  **Breaking (dev):** sesi login lama tidak berlaku (issuer JWT & kunci localStorage berganti); `./gema` → `./rave`;
  `GEMA_PGPORT` → `RAVE_PGPORT`. Data dev lama dipindahkan otomatis oleh `scripts/dev-db.sh`.
- Docker development (`docker-compose.yml`) dan production (`docker-compose.prod.yml`, nginx, Caddy TLS opsional).
- Versioning: `npm run release`, CHANGELOG, workflow rilis GHCR, `/v1/version`, deteksi `version_drift` di `/v1/status`.
- Kesiapan go-live: `npm run prod:preflight`, validasi secret saat boot, CORS terbatas di produksi, docs/GO-LIVE.md.

### Ditambahkan
- **Edit rilis di Artist Studio**: rilis IN_REVIEW dapat ditarik kembali menjadi draf untuk diedit; rilis
  LIVE/SCHEDULED dapat diajukan perubahannya (judul, genre, label, eksplisit, tanggal rilis terjadwal, judul &
  eksplisit lagu) — ditinjau di antrean QC baru, data lama tetap tayang sampai disetujui, artis dinotifikasi.
  Migrasi catalog `010_release_changes_lyrics`.
- **Pengaturan lirik**: artis mengelola lirik tiap lagu (teks biasa atau LRC tersinkron, impor .lrc/.txt, alat
  sinkron ketuk-waktu memakai pratinjau audio, bahasa), validasi stempel waktu & durasi, tercatat di audit log.

### Diperbaiki (audit basecode 2026-11-12)
- Adapter email `log` tidak lagi mencatat subjek — kode OTP login & tanda tangan kontrak tidak masuk log produksi.
- Daftar rilis Studio & antrean QC dimuat batch (2 query, bukan 3+ per rilis) dengan batas; status QC divalidasi.
- Index baru: `tracks.isrc`, `lower(tracks.title)`, rilis per artis, kolaborator playlist per pengguna
  (migrasi catalog `011_perf_indexes`, library `004_perf_indexes`).
- Library: ringkasan dibatasi (riwayat dengar 500 terbaru, follow/simpanan 500); tab Album memakai endpoint batch
  baru `GET /v1/catalog/releases?ids=` (sebelumnya 1 request per album, maks. 30).
- Halaman artis: lagu populer & diskografi dimuat paralel, diskografi dibatasi 100.
- Dihapus: dependency `ogl`, `@hugeicons/*` (diganti lucide), export yang tidak dipakai, build lama `apps/web/dist`;
  dokumen yang masih menyebut stack Docker dev diperbarui.

### Ditambahkan (sebelumnya)
- **Profil artis (Artist Studio)** didesain ulang: pratinjau publik langsung, kartu kelengkapan profil, bar simpan
  dengan peringatan perubahan belum tersimpan, cek ukuran foto/banner. **Tautan sosial & streaming** (Instagram,
  TikTok, YouTube, Spotify, Apple Music, dll., https + host sesuai platform, maks. 8) tampil di halaman artis.
  Foto/banner hanya dari unggahan Studio (URL eksternal ditolak). Migrasi catalog `009_artist_links`.
- **Ganti sampul rilis dari Artist Studio** (rilis LIVE lewat tinjauan QC) dan **Kurasi Artwork Super Admin**
  (ganti langsung / minta artis mengganti); grafik dasbor B2B dirapikan dengan palet RAVE tervalidasi.
- **`./rave dev` dengan auto-reload**: memuat `~/.rave/env.sh` sendiri, Vite polling otomatis di `/mnt/*`, service
  di-restart saat `src` berubah (`RAVE_WATCH`, `RAVE_WATCH_INTERVAL`); restart/stop mematikan seluruh pohon proses.

### Diperbaiki
- Gateway tidak meneruskan `/v1/admin/artwork` ke catalog (halaman Kurasi Artwork selalu 404).

- **Batch 2 go-live (kontrak & alur B2B)**: penampil PDF kontrak spk-v2 + PDF final bertanda tangan dengan Lembar
  Pengesahan & halaman verifikasi publik, tata letak kontrak profesional, pengaturan Legalitas & Dokumen, timeout status
  booking yang macet, notifikasi giliran tanda tangan, undangan & persetujuan split wajib sebelum QC, karya demo lokal
  (tanpa picsum) + fallback gambar di web.
- **Batch 1 go-live (keamanan & uang, docs/GO-LIVE-AUDIT.md)**: admin back office tidak lagi bertindak sebagai OWNER
  semua org/wallet; master audio wajib URL bertanda tangan; refund booking lewat mesin refund; rekening bank terenkripsi
  & payout manual oleh Finance di produksi; KYC wajib untuk payout & event bertiket; pajak/komisi/split dari kontrak;
  force majeure lewat mediasi; denda artis ditagih; ISRC/UPC tanpa kode palsu; klaim produk dikoreksi sesuai D-03.
- **Kesiapan go-live (BRD v3.0 §15.1):**
  - **Pengirim OTP & notifikasi** (`@rave/service-kit` `messaging`): email `resend`/`mailgun`/`postmark`/`webhook`,
    WhatsApp `meta` (Cloud API, templat OTP)/`webhook` — dipilih lewat `EMAIL_PROVIDER`/`WHATSAPP_PROVIDER`, default
    `log`. Dipakai OTP login, OTP tanda tangan kontrak, dan worker notifikasi (klaim batch, retry backoff,
    SENT/FAILED/SKIPPED). Kode yang gagal terkirim dihapus agar tidak memakan kuota. Preflight memberi BLOCKER bila `log`.
  - **Kontrol payout**: dual control (penarikan > `payout.approval_threshold_idr` menunggu persetujuan admin lain, izin
    baru `finance.payout`), penolakan dengan jurnal pembalik + notifikasi, masa tunggu rekening yang baru diganti
    (`payout.bank_change_cooldown_hours`). Antrean di Back Office → Finance; riwayat & status penarikan di Studio.
  - **Backup off-site + uji pemulihan**: sidecar `backup-offsite` (rclone: `dir`/`s3`/`rclone`, `.sha256`, retensi),
    `npm run prod:backup`, `npm run prod:backup-verify` / `backup:verify` (restore ke DB sementara, cek skema & ledger).
- **Dasbor Super Admin → Integrasi**: atur pengirim email (Resend/Mailgun/Postmark/webhook) dan payment gateway
  (sandbox/**Midtrans**) tanpa deploy; API key terenkripsi AES-256-GCM, tidak pernah dikirim balik ke browser,
  email uji & uji koneksi, riwayat perubahan + audit, kembali ke env kapan saja.
- **Adapter Midtrans**: checkout Snap (redirect), notifikasi `/v1/webhooks/pg/midtrans` (signature SHA-512),
  `POST /v1/finance/invoices/:id/checkout` & `/sync`, refund API (kartu, GoPay, ShopeePay, QRIS). Invoice
  menyimpan penyedianya (`invoices.provider`).
- Halaman **lirik** baru (latar titik & piringan RAVE, ikuti-lirik), **mode karaoke layar penuh** (sapuan baris,
  hitung mundur jeda, equalizer, kontrol sendiri), **Tambah ke playlist** di setiap daftar lagu, onboarding fan baru.
- **Master audio multi-format** di Artist Studio: WAV, FLAC, AIFF, ALAC/AAC (M4A), MP3, OGG, Opus — divalidasi ffmpeg
  (codec, sample rate, bit depth, durasi). Worker transcoding (`audio-transcode`) membuat rendisi AAC 64/160/320 dan
  FLAC (≤ 24-bit/96 kHz, hanya dari master lossless); antrean di DB (`FOR UPDATE SKIP LOCKED`, 3× percobaan, pulih
  setelah restart). Badge format & status pengolahan per lagu di Studio.
- **AAC 320 & Lossless (FLAC) khusus Premium** (menggantikan D-03 "lossless gratis"): pemilihan rendisi di
  `@rave/domain/audio` (`resolvePlayback`), `quality_capped` di respons sesi, opsi terkunci di Pengaturan fan,
  berkas rendisi Premium hanya via URL bertanda tangan. Akun demo `premium@rave.id`.
- **Sampul playlist** unggahan pengguna (`purpose: "playlist"`, ≤ 8 MB, ≥ 300 px), `has_custom_cover`.
- Font primer kedua (Rubik Dirt) yang bisa dipilih di Branding & Tema; logo partner pita kuning dikelola di Editor
  Landing (tautan http/https), publikasi tanpa input alasan (alasan audit diisi otomatis).

### Diperbaiki / stabilitas
- Gateway menjawab **503 + Retry-After** (bukan 500) saat service upstream tidak terjangkau; 504 untuk timeout.
- `max_connections` Postgres dinaikkan (dev 300, prod 250) — dev + e2e terisolasi sempat kehabisan koneksi.
- `./rave restart-*` tidak lagi bergantung pada `fuser` dan tidak gagal diam-diam saat service sudah mati;
  Vite dijalankan `--strictPort`.
- Media catalog mendukung **Range (206)** untuk seek; deteksi file yatim memperhitungkan rendisi audio & sampul playlist.
- Dropdown menu pengguna dasbor tidak lagi tertimpa kartu.
- `e2e:isolated`: batas tunggu bisa diatur, pesan galat menyebut service yang belum siap, deteksi port "bad port"
  fetch; langkah PDF tidak lagi membuat suite crash.
- Dependensi: patch keamanan non-breaking (undici, fastify, body-parser, qs, vite, …).

### Dokumentasi
- BRD v3.0 & TDD v3.0 (Word, di luar repo: `RAVE Apps/RAVE_BRD_v3.0.docx`, `RAVE_TDD_v3.0.docx`) menggantikan
  `GEMA_BRD_TDD_v2.0.docx`; README (190 skenario e2e) & status Tahap 4 Generated Contract diperbarui.

## [0.1.0] — 2026-11-09

Baseline sebelum versioning: fondasi microservices, fan app, Artist Studio, Promotor Hub, Back Office, Super Admin,
live streaming, iklan, dan Generated Contract tahap 1–3.
