# Kesiapan go-live RAVE

Hasil audit 2026-11-10, diperbarui 2026-11-12 terhadap BRD v3.0 §15.1. Status: **kode & infrastruktur siap; sisa blocker adalah keputusan/kontrak vendor dan data legal**.
Jalankan `npm run prod:preflight` sebelum setiap deploy; blocker di bawah juga muncul sebagai peringatan di sana.

> **Audit ulang 12 Nov 2026 (BRD/TDD v3.0): lihat [`docs/GO-LIVE-AUDIT.md`](GO-LIVE-AUDIT.md)** — menemukan P0 tambahan
> di keamanan (hak admin, kebocoran master audio), alur uang (refund booking, eksekusi payout, pajak/split, pembatalan),
> kontrak final, dan klaim produk. Tabel di bawah hanya mencakup blocker integrasi vendor.

## P0 — wajib sebelum menerima pengguna publik

| # | Item | Kondisi sekarang | Yang dibutuhkan |
| --- | --- | --- | --- |
| 1 | **Pengiriman OTP & notifikasi** | **Adapter siap** (`packages/service-kit/src/messaging.ts`): email `resend`/`mailgun`/`postmark`/`webhook`, WhatsApp `meta` (Cloud API, templat OTP)/`webhook`. Dipakai OTP login (`iam`), OTP tanda tangan kontrak (`booking`), dan worker notifikasi (retry + backoff, status SENT/FAILED/SKIPPED). Default `log` → preflight memberi BLOCKER | Pilih vendor (Q-01), lalu atur di **dasbor Super Admin → Platform → Integrasi** (provider, API key terenkripsi, alamat pengirim dengan SPF/DKIM) dan klik *Kirim email uji*; alternatif env `EMAIL_PROVIDER`. WA (env): templat autentikasi `rave_otp` disetujui Meta |
| 2 | **Payment gateway** | **Adapter Midtrans siap** (Snap redirect, notifikasi diverifikasi `signature_key` SHA-512, tarik status saat pengguna kembali, refund API untuk kartu/GoPay/ShopeePay/QRIS; VA → transfer manual Finance). Diatur di dasbor Super Admin → Integrasi (mode sandbox/produksi, server key terenkripsi, uji koneksi). Invoice mengingat penyedianya sehingga refund lewat jalur yang sama | Kontrak Midtrans (Q-02) + struktur escrow (D-01); isi kunci di dasbor, pasang Notification URL di dasbor Midtrans, uji checkout sandbox end-to-end dengan kunci sandbox asli, lalu ganti ke mode produksi |
| 3 | **E-sign kontrak** | `ESIGN_PROVIDER=OTP_NATIVE` — bergantung pada OTP (#1) | Setelah #1 berjalan; opsional Privy/Vida (Tahap 8) untuk tanda tangan tersertifikasi |
| 4 | **Data legal & identitas** | Placeholder: entitas "PT RAVE" di templat kontrak, kode registran ISRC `ID-GM1`, domain `rave.id` (URL problem RFC 9457, email dukungan `bantuan@rave.id`) | Isi nama badan hukum, kode registran ISRC resmi, domain & email nyata (`general.support_email` di Super Admin) |
| 5 | **Backup off-site** | **Mekanisme siap**: sidecar `backup-offsite` (rclone; `dir`/`s3`/`rclone`) menyalin dump + `.sha256`, retensi, gagal bila dump basi; uji pemulihan otomatis `npm run prod:backup-verify` (sha256, restore transaksional, skema, ledger seimbang) — lulus di dev & prod lokal | Pilih tujuan off-site (bucket dengan versioning/object lock atau NAS) → isi `BACKUP_OFFSITE*`; jadwalkan drill bulanan (docs/DEPLOYMENT.md §Backup & pemulihan). File unggahan (audio, PDF kontrak) belum ikut — butuh keputusan object storage |

| 6 | **Kontrol payout (dual control & masa tunggu rekening)** | **Selesai**: penarikan > `payout.approval_threshold_idr` menunggu persetujuan admin lain (izin baru `finance.payout`, pemohon/anggota wallet tidak bisa memutuskan), penolakan membalik jurnal ke wallet + notifikasi; penarikan ke rekening yang baru diganti ditahan `payout.bank_change_cooldown_hours`. Antrean di Back Office → Finance, riwayat & status di Studio → Keuangan. Diuji e2e | Tetapkan ambang & masa tunggu final bersama Finance |
| 7 | **S&K Escrow & Layanan Kontrak Artis–Promotor (#115 D)** | Gerbang **fail-open**: `legal.escrow_terms_version` kosong = transaksi artis–promotor berjalan TANPA persetujuan (mesin menulis peringatan sekali per proses di log booking/finance bila kosong di produksi) | Naskah `docs/legal/KETENTUAN-ESCROW-KONTRAK.md` disahkan advokat & diterbitkan → isi `legal.escrow_terms_version` **dan** `legal.escrow_terms_sha256` (`sha256sum` berkas terbit) → uji satu inquiry/bayar DP → cek baris `escrow_terms.accept` di audit_logs memuat `text_sha256`. Perubahan setting tercatat di riwayat settings (nilai lama/baru) |

## P1 — sangat disarankan (minggu pertama)

- **Object storage** untuk upload & HLS (sekarang volume lokal; gateway menerima body s.d. 2 GB). Target: presigned URL ke S3/GCS.
- **Monitoring & alert** — *alat siap*: `npm run monitor:prod` (status/versi, koneksi & ukuran Postgres, outbox,
  dead letter, disk volume `storage` & data Postgres, umur backup) dengan alert ke `ALERT_WEBHOOK_URL` (Slack/Discord,
  de-duplikasi). **Penjadwalan & alert email siap di repo (#2, 2026-11-23)**: systemd timer tiap 5 mnt
  (`scripts/install-monitor.sh`, `infra/systemd/`), alert email SMTP/Resend + webhook dengan anti-spam & `--test-alert`,
  uptime eksternal GitHub Actions (`.github/workflows/uptime.yml`). **Sisa (pengguna)**: pasang timer di VPS, isi
  `/etc/rave/monitor.env`, set `RAVE_STATUS_URL`, terima satu alert uji (docs/OPERATIONS.md §2.3–2.6). Metrik
  Prometheus/OTel & agregasi log JSON masih belum.
- **JWT RS256 + JWKS** (#39): **tahap 1 selesai** — verifikasi semua service menerima HS256 + RS256 (kid, JWKS lokal), penerbitan
  dikontrol `JWT_SIGN_ALG` (bawaan HS256, belum di-flip), `GET /.well-known/jwks.json`, runbook rotasi tanpa downtime di
  docs/DEPLOYMENT.md "Rotasi kunci JWT". **Sisa (butuh persetujuan)**: tahap 2 = flip `JWT_SIGN_ALG=RS256` di produksi setelah
  seluruh service tahap 1 ter-deploy & kunci produksi dibuat, lalu hapus penerimaan HS256 (dan putuskan nasib token service
  yang masih HS256) setelah ≥ 1 TTL (15 mnt).
- **Rotasi secret**: JWT (RS256 lewat runbook di atas; HS256/INTERNAL dengan restart) terdokumentasi; `KYC_KEY` tidak bisa dirotasi sederhana — data terenkripsi.
- **Uji beban** — *alat siap & diukur di dev* (`npm run loadtest:*`, docs/OPERATIONS.md): playback 30 VU p95 sesi
  175 ms / TTFA 278 ms (lolos); checkout tanpa oversell & idempotensi utuh; `POST /v1/ticketing/orders` p95 690–840 ms saat 30 pembeli berebut satu
  jenis tiket sebelum #36 tahap A → kini p95 ≈ 150–230 ms di dev (kunci kuota dipersempit, round-trip fase 2–3 dikurangi;
  tabel di OPERATIONS.md §4.3). Tetap ukur ulang di server produksi sebelum event besar; waiting room (#36 tahap B) belum
  dikerjakan. Batas order tiket gateway kini pengaturan Super Admin `security.rate_limit_ticket_orders_per_minute` (default 30/mnt/akun).
- Mengurangi 241 pemakaian `any` (log-development.md) dan menyatukan library ikon.

## Sudah siap (dikerjakan di audit ini)

- [x] Rebranding penuh GEMA → RAVE: paket `@rave/*`, token CSS `rave-*`, env `RAVE_*`, DB/role `rave`,
      issuer JWT `rave-iam`, kanal NOTIFY `rave_settings`/`rave_bus`, nomor kontrak `RAVE/SPK/...`, payload QR `RAVE1.`,
      skrip `./rave`. Data dev lama (`~/.gema`, DB `gema`) dimigrasikan otomatis oleh `scripts/dev-db.sh`.
- [x] Docker **development** dihapus (2026-11-12, konsumsi CPU tinggi) — development memakai `./rave start` tanpa Docker.
- [x] Docker **production** (`docker-compose.prod.yml`): image per service bertag versi, non-root (`node`), `tini`,
      HEALTHCHECK, `no-new-privileges`, rotasi log, Postgres tidak terekspos, nginx (cache aset, header keamanan,
      SPA fallback, proxy `/v1`), Caddy HTTPS opsional, Chromium untuk PDF kontrak, ffmpeg untuk live, pg_dump untuk backup.
- [x] **Preflight** produksi (`npm run prod:preflight`): secret wajib ≥ 32 karakter & unik, bukan nilai dev,
      password DB kuat, `PUBLIC_WEB_URL`, compose valid. Service juga menolak boot dengan konfigurasi dev
      (secret bawaan/pendek, `PUBLIC_WEB_URL` kosong, `RAVE_FAST_CLOCK`/`PAYOUT_AUTO_COMPLETE`/`ROYALTY_ALLOW_OPEN_PERIOD`=1).
      `NODE_ENV` selain kosong/`development`/`test` diperlakukan sebagai produksi (gagal-tertutup).
- [x] **CORS** dibatasi di produksi (default hanya `PUBLIC_WEB_URL`; `CORS_ORIGINS` untuk tambahan).
- [x] **Versioning**: SemVer tunggal, `npm run release`, CHANGELOG otomatis, tag → image GHCR + GitHub Release,
      versi di `/healthz`, `/v1/version`, `/v1/status` (deteksi drift), dan dasbor Back Office (docs/VERSIONING.md).
- [x] **Operasional**: `scripts/prod.sh` (build/pull/up/rollback/smoke/logs), CI membangun image di setiap PR.

## Menunggu server & domain final (notice persiapan, audit 2026-11-21)

Sengaja belum dikerjakan sampai env server baru dan alamat domain tetap. Selesaikan sebelum/saat hari-H:

- [ ] **Env server nyata**: `.env.production` baru untuk server target — `PUBLIC_WEB_URL` (domain final), `CORS_ORIGINS`
      (tambahkan origin aplikasi desktop/Tauri bila perlu), `EMAIL_FROM` dari domain sendiri, secret baru (bukan salinan
      prod-lokal), `PG_WEBHOOK_SECRET` ≥ 32 karakter; `npm run prod:preflight` tanpa BLOCKER.
- [ ] **RTMP live**: subdomain DNS-only (mis. `ingest.<domain>`, proxy Cloudflare tidak meneruskan port 1935) →
      `LIVE_RTMP_PUBLIC_URL`; kosong = diturunkan dari host `PUBLIC_WEB_URL`.
- [ ] **Pengaturan Super Admin setelah naik**: matikan `live.demo_channel` (ffmpeg terus siaran bila DB berisi data demo),
      `general.support_email` ke email resmi.
- [x] **Keputusan produk — harga tier di Landing** (diputuskan 2026-12-05: Starter untuk artis/manajemen **berbayar**): Landing kini
      membaca `subscription.pro_price_starter_idr` / `pro_price_label_idr`; kartu Starter menampilkan take rate Pro (artis 5% · promotor 3%) sesuai
      matriks fitur (`PRO_FEATURES`: semua paket berbayar `reducedTakeRate`). Harga 0 → kembali ke "Gratis"/"Hubungi kami".
- [x] **PPN langganan & kompensasi pembatalan artis** kini setting (Super Admin → Monetisasi → Keuangan):
      `finance.subscription_ppn_pct` (default 11) dan `finance.artist_cancel_penalty_pct` (default 25, dibekukan per kontrak).
- [ ] **Unduhan aplikasi**: setelah build installer/APK baru (`build-apk.bat <domain final>`, installer desktop dengan
      `VITE_RAVE_API=<domain final>`), jalankan `npm run apps:publish` lalu salin folder `downloads/` ke server (bind mount
      `./downloads:/srv/downloads:ro` di service web). Tanpa manifest, tombol unduh menampilkan "segera".
- [x] **Kosmetik**: footer & logo email `brandedEmail` kini memakai `general.platform_name` (issue #22).
- [ ] **Uji di lingkungan nyata** (rincian callback/webhook: bagian "Uji callback & webhook" di bawah): smoke + `npm run monitor:prod`, login OTP lewat email sungguhan, redirect OAuth Google
      dengan domain final, checkout + webhook Midtrans (sandbox → production), link email/kontrak mengarah ke domain final,
      ingest RTMP dari luar jaringan, backup off-site + `prod:backup-verify`, aplikasi mobile/desktop menunjuk domain final.

## Uji callback & webhook (gerbang wajib go-live)

Semua jalur **masuk dari pihak luar** (callback/webhook/redirect) hanya bisa dibuktikan dengan **kiriman asli dari vendor** — tes
otomatis memakai tanda tangan buatan sendiri, jadi lulusnya tes tidak membuktikan skema vendor benar. Setiap baris di bawah wajib
dicentang di **domain final**, dengan akun vendor sungguhan (sandbox dulu bila ada, lalu produksi), sebelum `general.registrations_open`
dibuka. Catat tanggal, penguji, dan bukti (tangkapan layar / baris log) di kolom Bukti.

| # | Jalur | URL / titik masuk (domain final) | Cara uji dengan kiriman asli | Lulus bila | Bukti |
|---|---|---|---|---|---|
| 1 | **Midtrans — notifikasi pembayaran** | `POST <PUBLIC_WEB_URL>/v1/webhooks/pg/midtrans` (Payment Notification URL di dasbor Midtrans) | Dasbor Midtrans → kirim notifikasi uji **dan** satu checkout nyata: `settlement`/`capture`, lalu `deny`, `cancel`, `expire` | `settlement` → invoice PAID + ledger seimbang; `deny` → order tetap tertunda (tidak batal); `expire` → invoice kedaluwarsa; tanda tangan salah → 401; kiriman ulang tidak menggandakan jurnal | ☐ |
| 2 | **Midtrans — redirect kembali (finish)** | `finish_url` Snap → halaman RAVE | Selesaikan checkout Snap (sandbox lalu produksi) dari web **dan** aplikasi | Pengguna kembali ke halaman benar; status ditarik ulang bila webhook terlambat | ☐ |
| 3 | **Midtrans — refund** | API refund + notifikasi refund | Refund satu transaksi kartu/GoPay/QRIS sandbox dari Back Office | Refund tercatat COMPLETED/PENDING→COMPLETED di Finance; wallet/ledger konsisten; VA → antrean transfer manual | ☐ |
| 4 | **Webhook PG generik dimatikan** | `POST /v1/webhooks/pg/:provider` | Kirim `curl` tanpa/dengan tanda tangan ke provider selain `midtrans` di produksi | Ditolak (lihat GO-LIVE-VPS "matikan webhook PG generik") | ☐ |
| 5 | **Saweria — webhook saweran** (#51) | `POST <PUBLIC_WEB_URL>/v1/webhooks/saweria/<token>` (URL dari Studio → Saweran) | Tempel URL + Stream Key di Saweria → Integrasi → Webhook, kirim **tes dari Saweria** saat siaran LIVE | Alert tampil di chat & overlay OBS; **skema tanda tangan terverifikasi** (HMAC-SHA256 atas `version+id+amount_raw+donator_name+donator_email`, header `Saweria-Callback-Signature` — saat ini asumsi dari sumber pihak ketiga; bila 401 pada kiriman asli, koreksi hanya di `packages/domain/src/saweria.ts`); kirim ulang tidak menggandakan alert; tanpa siaran aktif → 200 diabaikan | ☐ |
| 6 | **OAuth Google — redirect & callback** | `GET/POST /v1/auth/oauth/google/callback`, `/start`, alur aplikasi & `native` | Login Google dari web, aplikasi desktop (Tauri), dan APK dengan domain final; daftarkan redirect URI di Google Cloud Console | Akun masuk/terbuat; `confirm=1`/state tidak bisa dipakai ulang; redirect URI persis cocok | ☐ |
| 7 | **OTP & notifikasi — pengiriman email/WA** | Adapter `resend`/`mailgun`/`postmark`/`webhook`, WhatsApp Meta Cloud API | Daftar/login dengan email & nomor sungguhan; pastikan SPF/DKIM/DMARC lulus (cek header "Authentication-Results") | Kode OTP tiba < 1 menit di kotak masuk (bukan spam); OTP tanda tangan kontrak tiba; status gagal tercatat & dijadwalkan ulang | ☐ |
| 8 | **Tautan di email & kontrak** | Tautan EPK, verifikasi kontrak (`/verify/:id`, QR PDF), unduhan, share | Klik tautan dari email asli & pindai QR PDF kontrak dengan ponsel di luar jaringan lokal | Semua menunjuk domain final (bukan localhost/domain sementara) dan terbuka | ☐ |
| 9 | **RTMP ingest dari luar jaringan** | `rtmp://ingest.<domain>:1935/live` (DNS-only, bukan proxy Cloudflare) | Siaran dari OBS/Larix di jaringan lain | Status LIVE, HLS terputar, putus-sambung → INTERRUPTED → LIVE | ☐ |
| 10 | **Monitor & alert** | `RAVE_STATUS_URL`, timer systemd, uptime GitHub Actions | `npm run monitor -- --test-alert` + matikan satu layanan sebentar | Satu alert uji + satu alert gangguan + pemulihan diterima di email | ☐ |
| 11 | **Backup off-site & pemulihan** | sidecar `backup-offsite` | `npm run prod:backup-verify` + pulihkan ke database kosong | sha256 cocok, ledger seimbang setelah restore | ☐ |
| 12 | **Aplikasi desktop & mobile** | `VITE_RAVE_API=<domain final>`, `CORS_ORIGINS` | Masuk, putar, bayar Premium sandbox, tonton live dari installer & APK baru | Semua alur bekerja tanpa galat CORS; manifest unduhan benar | ☐ |

Aturan: callback yang **belum pernah dibuktikan dengan kiriman asli** dianggap **belum siap**, walau tes otomatis hijau. Jika vendor
mengubah skema (mis. tanda tangan), perbaiki di satu fungsi adapter dan ulangi baris terkait. Jangan menaruh kunci/rahasia vendor di
dokumen ini atau di bukti — samarkan sebelum dilampirkan.

## Runbook hari-H

1. `git checkout vX.Y.Z` di server, `.env.production` terisi, `npm run prod:preflight` lolos tanpa BLOCKER.
2. `npm run prod:up` → smoke test lolos.
3. Super Admin pertama: daftar lewat OTP (butuh P0 #1), lalu promosikan satu kali via SQL:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.production exec postgres \
     psql -U rave -d rave -c "UPDATE iam.users SET is_admin = true, admin_role = 'SUPER_ADMIN' WHERE email = '<email-anda>'"
   ```
   Lalu atur Platform → Pengaturan (email dukungan, modul aktif, komisi, kuota storage, jadwal backup).
4. Matikan pendaftaran publik (`general.registrations_open`) sampai siap, atau aktifkan mode pemeliharaan untuk soft launch.
5. Pantau `GET /v1/status` dan log 24 jam pertama; siapkan `scripts/prod.sh rollback <versi sebelumnya>`.

## KYC dan WhatsApp (`kyc.require_phone`)

Selama penyedia WhatsApp belum aktif (`WHATSAPP_PROVIDER=log`), pengaturan `kyc.require_phone` dibiarkan **mati** (bawaan) agar KYC bisa dituntaskan tanpa nomor WhatsApp. Saat penyedia WhatsApp sudah aktif dan `kyc.require_phone` dinyalakan (Super Admin, dengan alasan):

- Hanya pengajuan baru dan persetujuan admin berikutnya yang mewajibkan WhatsApp. Akun yang **sudah VERIFIED tanpa WhatsApp tidak dicabut otomatis**.
- Audit `verification.approved` mencatat `phone_verified` dan `phone_required` untuk tiap persetujuan.
- Bila kebijakan ingin menegakkan ulang, daftar dulu pengguna terdampak (schema `iam`):

```sql
-- Sama dengan checklist aplikasi (core.ts): WhatsApp terverifikasi = users.phone terisi DAN identitas whatsapp
-- dengan subject = users.phone. Mencakup juga identitas terverifikasi lewat KYC individual lama (kyc_submissions).
SELECT u.id, u.display_name, u.verified_at
  FROM iam.users u
 WHERE u.deleted_at IS NULL
   AND (u.verified_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM iam.kyc_submissions k WHERE k.user_id = u.id AND k.level = 'INDIVIDUAL' AND k.status = 'VERIFIED'))
   AND NOT (u.phone IS NOT NULL
            AND EXISTS (SELECT 1 FROM iam.identities i WHERE i.user_id = u.id AND i.provider = 'whatsapp' AND i.subject = u.phone))
 ORDER BY u.verified_at NULLS LAST;
```

Lalu minta mereka menautkan WhatsApp (Pengaturan → Verifikasi) atau cabut verifikasinya lewat Back Office dengan alasan.
