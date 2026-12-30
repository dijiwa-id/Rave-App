# Deployment RAVE (Docker)

Docker hanya dipakai untuk **production** (`docker-compose.prod.yml` + `.env.production`, Dockerfile di `infra/docker/`).
Development berjalan langsung di host tanpa Docker: `./rave start` (lihat README).

| | Production |
| --- | --- |
| Image | `rave-<service>:<versi>` (target `runtime`, per service) + `rave-web:<versi>` (nginx) |
| Kode | dibekukan di image |
| Data | tanpa seed; migrasi saja |
| Port terbuka | web 80 (atau Caddy 80/443), RTMP 1935; Postgres hanya 127.0.0.1 |
| Secret | wajib, divalidasi `prod:preflight` + saat boot (`service-kit/config.ts`) |

## Production (satu host Docker)

Prasyarat server: Docker Engine 24+ dengan Compose v2, 4 vCPU / 8 GB RAM (minimum), disk SSD untuk volume `storage`.

```bash
git clone <repo> && cd <repo> && git checkout vX.Y.Z
cp .env.production.example .env.production   # isi secret: openssl rand -hex 32
npm run prod:preflight                       # WAJIB lolos
npm run prod:build                           # atau tanpa build di VPS: RAVE_REGISTRY=ghcr.io/<org> npm run prod:pull
npm run prod:up                              # preflight → up -d → tunggu healthy → smoke test
```

HTTPS:

- **Caddy bawaan** — set `RAVE_DOMAIN`, `ACME_EMAIL`, `WEB_BIND=127.0.0.1:8081`, lalu `PROFILES=tls npm run prod:up`.
- **TLS di luar** (load balancer / Cloudflare) — arahkan ke port `WEB_BIND` (default 80).

Topologi:

```
internet ─► [Caddy :443] ─► web (nginx :8080) ─┬─ /            aset SPA (cache immutable untuk /assets)
                                               └─ /v1/*  ─► gateway :8080 ─► iam, catalog, ... (jaringan internal)
OBS/Larix ─► live :1935 (RTMP)                     Postgres :5432 (internal) · volume storage (/data)
```

### Hardening container (standar image & compose)

| Aspek | Penerapan |
|---|---|
| Multi-stage & base minimal | `Dockerfile.service`: manifests → deps-prod → transpile → runtime (Alpine, hanya dependensi produksi + JS hasil transpile). `Dockerfile.web`: build Node → runtime `nginx-unprivileged`. |
| Versi dipin | Base image = versi patch **+ digest** (`ARG NODE_IMAGE` / `NGINX_IMAGE`, `postgres`, `caddy` di compose). CI tidak lagi mendorong `:latest`; compose selalu memakai `${RAVE_VERSION}`. Perbarui tag+digest bersamaan (perintah di kepala Dockerfile.service). |
| Cache layer | Manifest `package*.json` disalin & `npm ci` dulu, kode sumber terakhir; cache npm via BuildKit `--mount=type=cache`. `.dockerignore` membuang `.git`, `node_modules`, `.env*`, log, tes, `storage`, `docs`. |
| Non-root | Service: user `node` (uid 1000). Web: nginx uid 101. Tanpa secret di `ARG`/layer — secret hanya dari `env_file` saat runtime. |
| Filesystem | `read_only: true` + `cap_drop: [ALL]` + `no-new-privileges` untuk semua service & web. Yang bisa ditulis: `tmpfs /tmp` (booking juga `/home/node` untuk Chromium; web juga `/etc/nginx/conf.d` untuk envsubst) dan volume `storage:/data`. Postgres/Caddy/rclone memakai filesystem image bawaannya (menulis ke volume datanya). |
| Healthcheck | Service: `HEALTHCHECK` image → `GET /healthz` (wget busybox). Web: `/nginx-health`. Postgres: `pg_isready`. Caddy: admin API `:2019`. `web` menunggu `gateway` healthy. |
| Graceful shutdown | `ENTRYPOINT ["/sbin/tini","--"]` + `CMD` exec form → Node menerima SIGTERM langsung (service-kit menutup HTTP, bus, pool). `stop_grace_period` 30 dtk (Postgres 60 dtk). |
| Sumber daya | `cpus`, `mem_limit`, `mem_reservation`, `pids_limit` di setiap container; nilai bisa diatur lewat env (`SVC_CPUS`, `SVC_MEM`, `PG_MEM`, `CATALOG_MEM`, `WEB_MEM`, …). Di VPS 2 GB turunkan `PG_MEM` & `*_MEM` sesuai beban. |
| Restart & log | `restart: always`; log `json-file` `max-size: 20m`, `max-file: 5` untuk semua container. |

Bila sebuah service gagal start dengan `EROFS: read-only file system`, berarti ada jalur tulis baru di luar `/tmp`/`/data`
— arahkan ke `UPLOAD_DIR`/`os.tmpdir()` atau tambahkan tmpfs spesifik untuk service itu (jangan matikan `read_only`).

### Operasional

```bash
npm run prod:status              # docker compose ps
npm run prod:logs -- gateway     # log satu service (JSON pino)
npm run prod:smoke               # /v1/version, /v1/status (semua service sehat & versi seragam), web, fitur v0.5.0 (di bawah)
SMOKE_URL=https://rave.dijiwa.web.id scripts/prod.sh smoke   # smoke ke URL lain (default dari WEB_BIND)
scripts/prod.sh rollback 0.1.0   # kembali ke image versi lama
```

**Monitoring terjadwal** (sekali per host, docs/OPERATIONS.md §2): `sudo scripts/install-monitor.sh install --dry-run`
→ `install` → isi `/etc/rave/monitor.env` (email alert) → `sudo scripts/install-monitor.sh test`. Timer
`rave-monitor.timer` tidak ikut di-restart oleh deploy dan tidak perlu dipasang ulang kecuali templat
`infra/systemd/*` berubah (jalankan ulang `install`; idempoten). Uptime eksternal: workflow `Uptime` +
variable repo `RAVE_STATUS_URL`. Setelah `npm ci` dihapus/`git clean -x`, monitor gagal ("monitor gagal") → `npm ci`.

### Update versi (rolling di satu host)

1. Di mesin rilis: `npm run release -- auto && git push --follow-tags` → CI mendorong image (docs/VERSIONING.md).
2. Di server: ubah `RAVE_VERSION` di `.env.production`, `scripts/prod.sh pull`, `npm run prod:up`.
   Compose hanya membuat ulang container yang image-nya berubah; migrasi berjalan otomatis saat service start.
3. `npm run prod:smoke` harus lolos (tanpa `version_drift`).

### Finance: tinjauan nama rekening bank (migrasi 016, issue #10)

- **Rolling deploy:** selama migrasi 016 berjalan, instance finance LAMA belum mengenal `bank_review` sehingga TIDAK menahan payout
  ke rekening `needs_review`. Hentikan/drain instance finance lama sebelum membuka traffic ke versi baru (jangan jalankan dua versi
  finance berdampingan); pastikan tidak ada payout diminta pada jendela itu atau tinjau payout yang dibuat saat itu secara manual.
- **Rekening lama = `legacy`:** tidak dicocokkan ulang dan tidak memblokir payout; pencocokan baru berjalan saat nomor/bank/nama pemilik
  berubah. Skrip tinjauan massal untuk rekening legacy masuk backlog.
- **Batas kontrol:** nama pemilik rekening diketik pengguna; kontrol ini menangkap salah ketik dan ketidakcocokan jujur, bukan rekening
  penampung yang disengaja. Kontrol kuat (inquiry nama rekening dari bank/penyedia disbursement) ada di backlog.
- Payout tertahan untuk rekening yang DITOLAK dibatalkan manual oleh admin (endpoint reject payout); tidak ada auto-reverse.

### Rotasi `MEDIA_SIGNING_SECRET` (ADR-0009)

Ganti dengan nilai acak baru (≥ 32 karakter), lalu recreate semua service. Semua tanda tangan lama langsung batal: tautan media & sesi
putar (klien membuat sesi baru), HLS live, tautan berkas kontrak, tautan berhenti langganan di email lama, dan URL overlay live di OBS
(kreator harus menyalin ulang).

### Rotasi kunci JWT (RS256 + JWKS, issue #39)

Token akses (15 mnt) dapat bertanda tangan **HS256** (bawaan, `JWT_SECRET`) atau **RS256**. Semua service **selalu menerima keduanya**;
yang menentukan hanya penerbit (IAM) lewat `JWT_SIGN_ALG` (bawaan `HS256`). Verifikasi sepenuhnya lokal: tiap service memuat kunci publik
dari env/berkas **sekali saat start** (tanpa panggilan ke IAM per request, tanpa fetch JWKS), jadi IAM mati tidak menghentikan verifikasi.
`kid` = thumbprint RFC 7638 kunci publik (otomatis). Token service-to-service tetap HS256 (`JWT_SECRET`) agar hanya IAM memegang kunci privat.

Variabel: `JWT_PRIVATE_KEY_FILE` | `JWT_PRIVATE_KEY_PEM` (PKCS8 RSA ≥ 2048 bit; **hanya IAM**), `JWT_PUBLIC_JWKS_FILE` | `JWT_PUBLIC_JWKS`
(JWKS berisi kunci publik **aktif + sebelumnya**; **semua service**), `JWT_SIGN_ALG`. Endpoint publik `GET /.well-known/jwks.json`
(IAM, lewat gateway & nginx) menyajikan JWKS itu untuk klien/audit (cache 5 mnt) — bukan dipakai antar-service.

**Aktivasi pertama (HS256 → RS256) & rotasi kunci — urutan wajib (tanpa downtime):**
1. Buat kunci baru: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out jwt-2026-12.pem`; turunkan JWKS publik (mis.
   `node -e "const c=require('crypto');const k=c.createPublicKey(c.createPrivateKey(require('fs').readFileSync('jwt-2026-12.pem'))).export({format:'jwk'});console.log(JSON.stringify({keys:[k]}))"`).
   Untuk rotasi, gabungkan kunci publik lama + baru dalam satu `{"keys":[...]}` (kid dihitung otomatis; JWK tanpa `kid` OK).
2. **Publikasikan dulu**: taruh JWKS (lama+baru) di `JWT_PUBLIC_JWKS_FILE` semua service. Penerbit masih memakai kunci/algoritma lama.
3. Deploy **semua** service (restart memuat kunci). Tunggu `prod:smoke` hijau tanpa `version_drift`. Sekarang semua verifier menerima kunci baru.
4. **Ganti penerbit**: pasang `JWT_PRIVATE_KEY_FILE` baru (+ `JWT_SIGN_ALG=RS256` bila ini aktivasi pertama) di IAM saja, restart IAM.
   Cek `GET /.well-known/jwks.json` memuat kedua kid, login → token berheader `alg=RS256` + `kid` baru.
5. **Tunggu ≥ 1 TTL akses (15 mnt, beri 20)** supaya semua token bertanda kunci lama habis; token refresh tidak terpengaruh (opak, di DB).
6. **Buang kunci lama** dari JWKS semua service, deploy ulang. Token bertanda kunci lama kini 401 (klien refresh otomatis).

**Rollback ke HS256 (kapan saja, tahap 1):** set `JWT_SIGN_ALG=HS256` (atau hapus) di IAM, restart IAM. Token RS256 yang sudah terbit
tetap valid sampai kedaluwarsa karena JWKS masih dimuat; setelah itu kunci boleh dibuang. Kunci privat **bocor**: lakukan langkah 1–6 dengan kunci baru
tanpa menunggu jadwal, dan keluarkan kunci lama dari JWKS segera (token lama 401; klien refresh).
**Kunci privat IAM hilang**: tidak ada yang bisa menerbitkan RS256 — set `JWT_SIGN_ALG=HS256` (login tetap jalan), buat kunci baru, ulangi dari langkah 1.
Preflight (`scripts/prod-preflight.sh`) memperingatkan bila `JWT_SIGN_ALG=RS256` tanpa kunci privat/JWKS.

### Rollback

`scripts/prod.sh rollback <versi>` menjalankan image lama. **Migrasi DB tidak di-rollback** — aman selama rilis
mengikuti pola expand → contract (docs/VERSIONING.md). Bila rilis membawa migrasi destruktif, pulihkan dari backup.

### Backup & pemulihan

Target go-live (docs/GO-LIVE.md §P0 #5): salinan **harian ke luar host** + **uji pemulihan** rutin.
RPO granular (≤ 1 jam umum / ≤ 5 menit ledger, WAL archiving/PITR) belum dicakup di sini.

**Alur**

1. Service `platform` menjalankan `pg_dump | gzip` terjadwal (Platform → Pengaturan: `storage.backup_enabled`,
   `storage.backup_interval_hours` default 24, `storage.backup_keep` default 7) ke volume `storage`
   (`/data/backups/rave-<stamp>-<id>.sql.gz`, sha256 tercatat di tabel `platform.backups`). Manual: Super Admin → Platform → Backup.
2. Service `backup-offsite` (image `rclone/rclone`, ikut `prod:up`) membaca volume itu **read-only** dan tiap
   `BACKUP_OFFSITE_INTERVAL_HOURS` jam menyalin dump yang belum ada di tujuan, masing-masing dengan `<file>.sha256`
   (diuji `gzip -t` sebelum dikirim; mode `dir` memverifikasi ulang checksum di tujuan). Lalu retensi off-site.
   Gagal → baris log `[backup-offsite] GAGAL: …` dan coba lagi 30 menit kemudian. Skrip: `infra/docker/backup/offsite.sh`.
3. **Storage (opsional, `BACKUP_OFFSITE_STORAGE=1`)** — sidecar yang sama juga mencerminkan isi volume `storage` (upload audio/master,
   PDF kontrak, branding) ke `<tujuan>/storage/current/`, kecuali `backups/` (sudah dikirim sebagai dump) dan `live/` (HLS sementara).
   Berkas yang **dihapus atau ditimpa** di sumber tidak dibuang: dipindah ke `<tujuan>/storage/_trash/<stempel-UTC>/`
   (`rclone --backup-dir`, jalan di semua backend — tidak bergantung versioning bucket) dan baru dibersihkan setelah
   `BACKUP_OFFSITE_KEEP_DAYS` hari sejak penghapusan. Penjaga: sumber kosong padahal salinan off-site berisi → ditolak (keluar ≠ 0,
   tidak ada yang dihapus). Setelah sinkron, ukuran tiap berkas diverifikasi (`rclone check --one-way --size-only`).
   Mode `none` tidak berubah: flag diabaikan dengan peringatan. Berkas < 2 menit dilewati (masih ditulis).
4. `npm run prod:backup-verify` memulihkan dump ke database sementara dan memeriksa isinya (lihat *Uji pemulihan*).

**Konfigurasi** (`.env.production`; contoh lengkap di `.env.production.example`)

| Variabel | Default | Arti |
| --- | --- | --- |
| `BACKUP_OFFSITE` | `none` | `none` \| `dir` \| `s3` \| `rclone`. `none` = peringatan BLOCKER di preflight & log |
| `BACKUP_OFFSITE_DIR` | — | `dir`: path host disk kedua / mount NAS (dipasang ke `/offsite`). Harus disk lain dari volume Docker |
| `BACKUP_S3_URI` | — | `s3`: `s3://bucket/prefix`. Kredensial `RCLONE_S3_PROVIDER`, `RCLONE_S3_ACCESS_KEY_ID`, `RCLONE_S3_SECRET_ACCESS_KEY`, `RCLONE_S3_REGION`, `RCLONE_S3_ENDPOINT` (R2/Wasabi/MinIO/GCS) |
| `BACKUP_RCLONE_REMOTE` | — | `rclone`: `remote:path`, remote didefinisikan lewat env `RCLONE_CONFIG_<NAMA>_TYPE=…` (B2, SFTP, Drive, dst.) |
| `BACKUP_OFFSITE_KEEP_DAYS` | `30` | hapus salinan off-site lebih tua dari N hari (`0` = tidak pernah). Hanya dijalankan bila sinkron sukses & dump segar |
| `BACKUP_OFFSITE_INTERVAL_HOURS` | `6` | jeda antar-sinkron (hanya menyalin file baru, jadi murah) |
| `BACKUP_MAX_AGE_HOURS` | `30` | dump terbaru lebih tua dari ini = GAGAL (jadwal platform macet) |
| `BACKUP_OFFSITE_STORAGE` | `0` | `1` = sinkronkan juga volume `storage` (lihat alur no. 3). Default 0 → hanya dump DB (perilaku lama) |
| `BACKUP_STORAGE_TRANSFERS` / `BACKUP_STORAGE_CHECKERS` | `2` / `4` | batas paralelisme rclone agar RAM tetap di bawah `mem_limit` 256m (`GOMEMLIMIT=200MiB` di compose) |
| `BACKUP_STORAGE_BWLIMIT` | — | batas bandwidth rclone, mis. `2M` atau jadwal `08:00,512k 23:00,off` |
| `BACKUP_STORAGE_MAX_DELETE` | `500` | batas berkas yang boleh dihapus/dipindah ke `_trash` per sinkron; bila terlampaui sinkron GAGAL (volume salah pasang). Penghapusan besar yang disengaja: naikkan sementara, atau `-1` |

Saran bucket: aktifkan *object lock*/versioning dan buat kunci akses khusus yang hanya boleh `PutObject/GetObject/List/Delete`
pada prefix backup — server yang dibobol tidak boleh bisa menghapus semua salinan. Bila retensi diserahkan ke
*lifecycle rule* bucket, set `BACKUP_OFFSITE_KEEP_DAYS=0`.

```bash
npm run prod:preflight          # BACKUP_OFFSITE=none → peringatan BLOCKER; konfigurasi tidak lengkap → kesalahan
npm run prod:backup             # sinkron sekali sekarang; keluar ≠ 0 bila gagal (cocok untuk cron/monitoring)
npm run prod:logs -- backup-offsite
```

Tanpa sidecar (mis. cron host): `docker compose -f docker-compose.prod.yml --env-file .env.production run --rm --no-deps -T backup-offsite once`.

**Uji pemulihan** (`scripts/backup-verify.sh`)

Memulihkan dump ke database sementara `rave_restore_test_<waktu>` di server target (DB `rave` tidak disentuh),
lalu memeriksa: sha256 cocok dengan `.sha256` di sebelahnya, `gzip -t`, umur dump, restore dalam satu transaksi
dengan `ON_ERROR_STOP`, semua schema service ada beserta `_migrations`, jumlah baris tabel kunci, dan **ledger seimbang**
(total debit = kredit, tidak ada transaksi timpang/entri yatim). DB sementara dihapus di akhir (juga saat gagal).

```bash
npm run prod:backup-verify                                         # dump terbaru di volume storage → container postgres
bash scripts/prod.sh backup-verify --file /srv/offsite/rave-<stamp>-<id>.sql.gz   # salinan off-site
bash scripts/backup-verify.sh --url postgres://…@staging:5432/rave --file …        # server uji terpisah (disarankan untuk DB besar)
npm run backup:verify                                              # dev: dump terbaru di storage/backups → DATABASE_URL (.env)
npm run backup:verify -- --fresh                                   # dev: pg_dump baru lalu uji
BACKUP_VERIFY_NONEMPTY="iam.users catalog.tracks" npm run prod:backup-verify   # tabel yang wajib berisi
```

Opsi: `--keep` (DB sementara dibiarkan untuk diperiksa), `BACKUP_VERIFY_SCHEMAS`, `BACKUP_VERIFY_MAX_AGE_HOURS`.
Restore uji butuh ruang disk ± ukuran DB di server target; untuk DB besar arahkan `--url` ke server staging.

**Drill pemulihan (runbook)** — minimal bulanan dan setelah mengubah konfigurasi backup; catat hasilnya.

1. Ambil salinan **off-site** terbaru (bukan dari volume lokal) ke mesin uji, sertakan `.sha256`-nya.
2. `bash scripts/prod.sh backup-verify --file <salinan>` (atau `--url` ke staging) → harus `Uji pemulihan LOLOS`.
3. Catat tanggal, nama file, durasi restore, dan jumlah baris tabel kunci dari laporan.
4. Gagal → perlakukan sebagai insiden P1: backup dianggap tidak ada sampai drill lolos.

**Pemulihan sungguhan** (bencana / migrasi destruktif)

1. `scripts/prod.sh down` lalu `docker compose -f docker-compose.prod.yml --env-file .env.production up -d postgres`.
2. Verifikasi dump dulu: `sha256sum -c rave-<stamp>-<id>.sql.gz.sha256` (atau `backup-verify.sh --file … --keep`).
3. Kosongkan DB lalu restore:
   ```bash
   dc() { docker compose -f docker-compose.prod.yml --env-file .env.production "$@"; }
   dc exec -T postgres psql -U rave -d postgres -c 'DROP DATABASE rave WITH (FORCE)' -c 'CREATE DATABASE rave'
   gunzip -c rave-<stamp>-<id>.sql.gz | dc exec -T postgres psql -X -v ON_ERROR_STOP=1 --single-transaction -U rave -d rave
   ```
4. `npm run prod:up` (migrasi yang lebih baru dari dump dijalankan otomatis saat service start) → `npm run prod:smoke`.

**Pemulihan storage** (butuh `BACKUP_OFFSITE_STORAGE=1` sebelumnya; kredensial = env sidecar)

```bash
dc() { docker compose -f docker-compose.prod.yml --env-file .env.production "$@"; }
dc run --rm --no-deps -T backup-offsite list-trash                          # stempel batch berkas terhapus/tertimpa
dc run --rm --no-deps -T -v /srv/restore:/restore backup-offsite restore-trash 20261215T030102Z /restore/trash   # 1 batch
dc run --rm --no-deps -T -v /srv/restore:/restore backup-offsite restore-storage /restore/storage               # seluruh cermin
```

Hasilnya ditulis ke direktori yang diberikan (bukan menimpa volume). Setelah diperiksa, salin ke volume `storage`
(mis. `docker run --rm -v rave_storage:/data -v /srv/restore/storage:/src alpine cp -a /src/. /data/`; ganti nama volume sesuai `docker volume ls`)
lalu `chown` sesuai uid service. Invoice PDF ada di cermin yang sama (`invoices/`; sumbernya volume `invoices` yang dipasang `:ro` di `/invoices` pada sidecar — path terpisah, BUKAN mount bersarang di dalam `storage`, sehingga tata letak off-site tetap `storage/current/invoices/` dan tidak perlu folder mountpoint manual); pulihkan ke volume `invoices` (`... -v rave_invoices:/data -v /srv/restore/storage/invoices:/src alpine cp -a /src/. /data/`, uid node). Berkas kasus tunggal (kontrak yang terhapus) cukup diambil dari `restore-trash`.

**Drill otomatis lokal** (`scripts/backup-drill.sh`) — membuktikan seluruh rantai tanpa menyentuh produksi: sinkron DB+storage ke
target S3 sementara, hapus/timpa berkas lalu pulihkan dari `_trash`, penjaga sumber kosong, mode `none`, lalu restore penuh dari off-site
(sha256 → `backup-verify.sh` → storage identik) dengan waktu tercatat.

```bash
source ~/.rave/env.sh
DRILL_PG_URL=postgres://rave@127.0.0.1:55439/postgres bash scripts/backup-drill.sh     # rclone di PATH / RCLONE_BIN=…; target `rclone serve s3` lokal
# MinIO sungguhan (container sementara, bucket rave-drill sudah dibuat):
DRILL_S3_ENDPOINT=http://127.0.0.1:9000 DRILL_S3_KEY=… DRILL_S3_SECRET=… DRILL_PG_URL=… bash scripts/backup-drill.sh
```

Catatan hasil drill (mesin dev, data contoh 4,4 MB): DB dump 6 KB + 3–4 berkas storage; **RTO lokal** unduh dump + verifikasi/restore DB ≈ 1,7 dtk,
restore storage ≈ 0,8 dtk, total ≈ 2,5 dtk. RTO produksi dominan oleh volume data dan bandwidth ke bucket: perkiraan ≈ ukuran total ÷ bandwidth unduh
(mis. 20 GB pada 50 Mbit/s ≈ 55 menit) + waktu restore DB; ukur ulang dengan data nyata saat bucket final dipilih dan catat di sini.
RPO: dump harian (≤ 24 jam + interval sinkron 6 jam) dan storage ≤ interval sinkron (6 jam); berkas yang dihapus bisa dipulihkan selama `KEEP_DAYS`.

Catatan: tanpa `BACKUP_OFFSITE_STORAGE=1`, backup-offsite hanya menyalin **dump database**; file di volume `storage` (upload audio,
kontrak PDF, branding) harus diaktifkan lewat flag itu (atau dicadangkan terpisah). Volume `storage/live` (HLS) memang tidak dicadangkan.

### Pemantauan Prometheus + Alertmanager (opt-in, #37 tahap 3)

Profil compose `monitoring` (tidak ikut deploy default). Env baru (semua opsional, bawaan di compose): `PROMETHEUS_PORT` (19090), `ALERTMANAGER_PORT` (19093), keduanya hanya `127.0.0.1`;
`PROMETHEUS_MEM` (256m), `ALERTMANAGER_MEM` (64m), `PROMETHEUS_RETENTION` (7d), `PROMETHEUS_RETENTION_SIZE` (512MB), `MONITOR_ENV_FILE` (`/etc/rave/monitor.env`, kanal alert). Wajib: `METRICS_ENABLED=1` + `METRICS_TOKEN` di `.env.production`.
Prasyarat: Compose >= 2.24 (`env_file` `required: false`; `scripts/prod.sh up` menolak versi lebih lama dengan pesan jelas) — periksa `docker compose version` di VPS dulu. RAM tambahan ±55 MiB terukur (batas keras 320 MiB); disk puluhan MB (retensi 7 hari, maks 512 MB).
Aktivasi: set env metrik -> deploy (service membaca env saat start) -> `PROFILES=monitoring scripts/prod.sh up`. Rollback: `docker compose --profile monitoring stop prometheus alertmanager && docker compose --profile monitoring rm -f prometheus alertmanager`
(dan `METRICS_ENABLED` boleh dibiarkan; endpoint tetap tertutup tanpa token). Detail, alert, runbook: docs/OPERATIONS.md "Prometheus + Alertmanager".

### Log terpusat (opt-in, #37 tahap 4, ADR-0007)

Profil compose `logging` (tidak ikut deploy default; alert butuh juga `monitoring`). Env baru (semua opsional, bawaan di compose): `LOG_RETENTION_DAYS` (7), `LOG_MAX_MB` (512), `LOG_SERVICES` (12 service Node),
`LOG_SCRUB_SALT` (kosong = acak per start), `VECTOR_MEM` (128m), `VECTOR_CPUS` (0.25). Tanpa port host, tanpa `docker.sock`, tanpa egress; membaca bind `:ro` `/var/lib/docker/containers` HANYA untuk container proyek `rave`.
RAM tambahan Vector ±42-63 MiB terukur (batas keras 128 MiB); disk ±20 MB/hari mentah (maks 512 MB, retensi 7 hari). Prasyarat: Docker Engine yang memakai driver log `json-file` (sudah di compose); bila `/var/lib/docker` dipindah (`data-root`), sesuaikan path bind di service `vector`.
Aktivasi: `PROFILES="monitoring logging" scripts/prod.sh up` lalu `docker compose --profile monitoring up -d --force-recreate prometheus` (muat job/aturan log). Rollback: `docker compose --profile logging stop vector && docker compose --profile logging rm -f vector`
(log asli Docker tidak berubah; volume `vector_logs`/`vector_data` dibiarkan). Detail, query, alert, retensi: docs/OPERATIONS.md "Log terpusat". Butuh izin pemilik sebelum dinyalakan di VPS (berbagi server dengan Danantrex: ukur `free -m` sebelum/sesudah).

### Object storage S3/R2 (issue #38, ADR-0006) — tahap 1, MATI secara bawaan

Bawaan `STORAGE_DRIVER=local`: upload & media di volume `storage` seperti sebelumnya (tidak ada perubahan). Mengaktifkan bucket
= isi variabel di `.env.production` (semua service membaca `env_file`; hanya catalog yang memakainya) lalu restart catalog **setelah**
bucket siap dan berkas lama dimigrasi (tahap 2 — jangan aktifkan di produksi sebelum itu, berkas lama tidak ada di bucket;
sampai migrasi, rute media tetap menemukannya di cache lokal sehingga tidak putus, tetapi cache yang hilang = 404).

| Variabel | Bawaan | Keterangan |
|---|---|---|
| `STORAGE_DRIVER` | `local` | `local` \| `s3`. Nilai lain → catalog gagal start |
| `S3_ENDPOINT` | — | mis. `https://<acct>.r2.cloudflarestorage.com`, `https://s3.ap-southeast-3.amazonaws.com`, `http://127.0.0.1:9000` (MinIO, dev). Produksi wajib `https://` |
| `S3_BUCKET` | — | bucket PRIVAT (tanpa akses publik) |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | — | kunci khusus aplikasi pada bucket ini (bukan kunci akun): wajib Get/Put/Delete/Head; **ListBucket** opsional tetapi diperlukan untuk kapasitas (lihat "Kapasitas bucket") dan agar kunci hilang = 404, bukan 403 |
| `S3_REGION` | `auto` | R2 = `auto`; AWS = region sebenarnya (ikut ditandatangani) |
| `S3_PUBLIC_ENDPOINT` | = endpoint | host yang dijangkau PERAMBAN untuk presigned PUT, bila berbeda dari endpoint internal |
| `S3_PATH_STYLE` | `1` | `0` = virtual-hosted (`bucket.host`) |
| `S3_PRESIGN_TTL_S` | `900` | umur URL presigned PUT (60–3600) |
| `STORAGE_ALLOW_ENV_FALLBACK` | — | `1` = DARURAT, hanya produksi: bila platform tak terjangkau saat start, catalog/finance boleh memakai env (log PERINGATAN KERAS, `fallback_reason` terisi). Tanpa ini produksi gagal start (lihat bagian dasbor). Hapus setelah platform pulih |

#### Kapasitas bucket S3 (dasbor Infrastruktur → Storage)

S3 **tidak punya API kapasitas/kuota standar**: pemakaian dihitung dengan menjumlah ukuran objek (`ListObjectsV2`), kuota diisi manual.
- **Izin:** kunci aplikasi butuh `ListBucket` (Get/Put/Delete/Head saja tidak cukup). Tanpa itu dasbor menampilkan "izin List belum diberikan" — upload/unduh tetap berjalan.
- **Kuota:** isi `storage.s3_quota_gb` (Pengaturan → Storage) sesuai paket vendor (mis. Dahono); 0 = tidak diketahui (tanpa persentase & peringatan). Ambang `storage.s3_warn_pct` (bawaan 80) → alert Prometheus `RaveS3QuotaNearFull` (`rave_s3_used_pct`, `rave_s3_warn_pct`, `rave_s3_usage_status` di `/metrics` platform) + log peringatan.
- **Job:** service `platform` menghitung di latar belakang tiap `storage.s3_usage_interval_hours` (bawaan 6 jam; dicek tiap 10 mnt), per prefiks `uploads/`, `incoming/`, `invoices/`, `_rave-probe/`, lainnya. Snapshot terakhir di tabel `s3_usage_snapshots`; tren per jam di `storage_samples.s3_used_bytes`. Tombol hitung-ulang manual: `POST /v1/admin/platform/storage/s3/usage/refresh` (Super Admin; satu hitung sekaligus, jeda 60 dtk).
- **Biaya & durasi:** 1 request List per 1000 objek (bucket 1 juta objek ≈ 1000 request, puluhan detik–menit). Sebagian vendor menagih request List — naikkan interval bila perlu. Pagar: 5000 halaman (≈5 juta objek) atau 10 menit → angka ditandai `partial` (batas bawah). Driver `local`: tidak ada snapshot.

#### Eviction cache lokal (tahap 2 butir 3) — MATI secara bawaan

Pada driver `s3`, `UPLOAD_DIR` hanya cache kerja. Konsumen lokal (rute media gambar, varian gambar, artefak offline `offline.ts`, spektrum `spectrum.ts`,
pratinjau share `share.ts`, header artwork admin `admin.ts`, transcode `audio.ts`) memanggil `ensureLocal()` → berkas yang tak ada di cache diunduh dari `uploads/` di bucket.
Eviction menghapus berkas cache lama agar disk VPS berkurang.

**Syarat aktivasi (semua wajib sebelum `UPLOAD_CACHE_EVICT=1` di produksi)** — setelah eviction, bucket menjadi satu-satunya salinan sebagian besar berkas:
1. Migrasi berkas lama selesai & terverifikasi (`storage:migrate`, laporan gagal = 0).
2. **Backup bucket aktif**: versioning + object lock di bucket, atau salinan berkala ke bucket akun/vendor kedua (ADR-0006 butir 5). Tanpa ini satu salah hapus/kredensial bocor = data hilang permanen.
3. **Drill pemulihan dari bucket lulus**: pulihkan satu salinan bucket ke lingkungan kosong, putar satu lagu & tampilkan satu sampul; catat hasil & waktunya.
4. **Alat rollback siap & dicoba**: `npm run storage:hydrate -- --dry-run` lalu nyata (lihat di bawah) berjalan bersih di staging.

| Variabel | Bawaan | Keterangan |
|---|---|---|
| `UPLOAD_CACHE_EVICT` | `0` | `1` = nyalakan job `upload-cache-evict` (tiap 10 mnt). Tanpa efek pada `STORAGE_DRIVER=local` |
| `UPLOAD_CACHE_MAX_MB` | `2048` | batas total berkas langsung di `UPLOAD_DIR`. **Minimum 64** (nilai lebih kecil dijepit ke 64; kosong/bukan angka → bawaan). Terlampaui → hapus yang paling lama tak dipakai (LRU, `max(atime, mtime)`) |
| `UPLOAD_CACHE_MIN_AGE_MIN` | `150` | berkas yang dipakai/ditulis dalam N menit terakhir tak dihapus. Harus > `STALE_MIN` transcode (120). **Minimum 0** (0 = tanpa perlindungan umur, hanya uji/ops sadar risiko; kosong/bukan angka/negatif → bawaan 150) |
| `UPLOAD_CACHE_EVICT_SIZE_ONLY` | `0` | `1` = bila ETag bucket bukan MD5 polos (multipart `-N`, SSE-KMS/SSE-C), bandingkan **ukuran saja**. Lebih lemah (isi beda berukuran sama lolos) — nyalakan hanya bila bucket memang tak menghasilkan ETag MD5 |

Pengaman: berkas dihapus hanya bila bucket terkonfirmasi punya salinan **identik**: `HEAD uploads/<nama>` berukuran sama **dan** MD5 lokal == ETag MD5 polos
(ETag non-MD5 → dilewati kecuali opt-in di atas; galat bucket → dilewati). Tepat sebelum `rm`, berkas di-stat ulang: ukuran/mtime/atime berubah atau masuk jendela umur → dilewati.
`ofl-*` (artefak offline, turunan lokal), `*.part`, dan subfolder (`variants/`, `spectrum/`) tidak pernah dievict. Berkas yang dievict diunduh ulang otomatis pada
permintaan berikutnya (latensi pertama naik).

Perlindungan job panjang: pemanggil job (transcode per encode, artefak offline, spektrum) memanggil `ensureLocal(nama, { touch: 'force' })` yang menandai berkas dipakai
SEKARANG; ditambah umur minimum 150 mnt (> batas job 120 mnt). **Rute media (`routes.ts`) TIDAK men-touch**: berkas yang sedang di-stream ke pendengar tidak
terlindungi khusus — hanya terlindungi karena baru ditulis/dipakai atau karena eviction hanya menyentuh berkas lama; pada Linux, berkas yang terhapus saat
masih terbuka tetap terbaca sampai ditutup (stream berjalan tidak putus), dan permintaan berikutnya mengunduh ulang. Range-read di admin: tindak lanjut.

Log `cache upload lokal dievict` memuat jumlah & byte.

**Rollback ke `STORAGE_DRIVER=local`** (wajib bila eviction pernah menyala): hentikan eviction (`UPLOAD_CACHE_EVICT` dihapus + restart catalog), lalu
```
# env: STORAGE_DRIVER=s3 + S3_* (sama dengan catalog), DATABASE_URL (baca-saja), UPLOAD_DIR
npm run storage:hydrate -- --dry-run     # laporan: berapa berkas akan diunduh, mana yang hilang di keduanya
npm run storage:hydrate                  # unduh berkas yang dirujuk DB tetapi tak ada di UPLOAD_DIR
```
Skrip idempoten (berkas lokal tidak pernah ditimpa/dihapus), mengunduh ke `.part` lalu rename setelah verifikasi (ukuran + MD5 == ETag bila ETag MD5 polos),
dan keluar 0 **hanya bila semua berkas yang dirujuk DB ada di lokal**. Baru setelah itu set `STORAGE_DRIVER=local` & restart. "Hilang di keduanya" ≠ 0 =
kehilangan data → pulihkan dari backup bucket, jangan lanjut rollback.
Jalankan `storage:hydrate` dengan **UID/GID yang sama dengan container catalog** (mis. `docker compose run --rm --user <uid>:<gid> …`):
berkas milik user lain membuat `O_NOATIME` ditolak saat eviction menghitung MD5, sehingga berkas itu diam-diam tidak pernah dievict (gagal-aman,
tapi cache tidak menyusut). Bila hydrate dibunuh di tengah jalan, sisa `*.hydrate-<pid>.part` di `UPLOAD_DIR` tidak dievict maupun dibersihkan
otomatis — hapus manual setelah memastikan tidak ada hydrate yang berjalan: `find "$UPLOAD_DIR" -maxdepth 1 -name '*.hydrate-*.part' -mmin +60 -delete`.

Pemantauan & izin: kunci aplikasi sebaiknya punya `ListBucket` (agar kunci hilang = 404, bukan 403). Setiap 403 dari bucket menaikkan
`rave_objectstore_denied_total` di `/metrics` catalog — **alert bila naik terus** (kredensial salah/kedaluwarsa, izin dicabut, bucket salah).
Self-check manual sebelum aktivasi: dengan kredensial aplikasi, PUT lalu HEAD lalu DELETE satu objek `incoming/_selfcheck` (prefiks
karantina), pastikan sukses. `S3_PUBLIC_ENDPOINT` wajib `https://` di produksi. Avatar ikut bucket → butuh keputusan Legal (Pasal 56 UU PDP) sebelum aktivasi dengan vendor luar negeri (ADR-0006).

Persiapan bucket: (1) privat, tanpa ACL/kebijakan publik; (2) aturan lifecycle kedaluwarsa 1 hari untuk prefiks `incoming/` (karantina);
(3) CORS: izinkan `PUT` dari origin web (header `Content-Type`), `ETag` exposed; (4) versioning bila vendor mendukung.
Tidak ada port baru di host dan tidak ada server S3 lokal: uji otomatis memakai S3 tiruan dalam proses; kecocokan nyata diuji sekali ke bucket uji vendor terpilih sebelum aktivasi.
RAM: tidak ada dependensi baru, tidak ada service baru di produksi. Rollback: `STORAGE_DRIVER=local` + restart catalog.

#### Konfigurasi lewat dasbor (Platform → Integrasi → Penyimpanan)

Super Admin dapat mengatur driver (`local` / `s3`) dan kredensial S3-compatible (R2, AWS S3, MinIO, Dahono, dll. — netral vendor) di dasbor sebagai ganti env; nama field = nama env di tabel di atas. Secret key terenkripsi di DB (seperti integrasi lain) dan tidak pernah dikirim balik ke browser. Region `auto` diterima banyak vendor (R2/Dahono); AWS memakai region sebenarnya (mis. `ap-southeast-3`). Gaya alamat (path/virtual-hosted) dipilih di dasbor.
- **Prioritas:** konfigurasi dasbor menang atas env. Belum diatur / dihapus (Reset) → env (`STORAGE_DRIVER`, `S3_*`) seperti sebelumnya.
- **Berlaku setelah restart.** catalog dan finance membaca konfigurasi SEKALI saat start; tidak ada pergantian driver saat berjalan (berisiko memecah data). Dasbor menampilkan driver yang sedang aktif di tiap service dan penanda "tersimpan, belum aktif". Platform tak terjangkau saat start: **dev/non-produksi** → dicoba 6× (±10 dtk) lalu env + peringatan log. **Produksi (`NODE_ENV=production`)** → retry ±60 dtk dengan backoff (1,2,4,8,15,15,15 dtk), bila tetap gagal catalog dan finance **gagal start** dengan pesan jelas (driver tebakan bisa memecah data); `restart: always` di `docker-compose.prod.yml` mengulang start otomatis, jadi pulih sendiri begitu platform naik (catalog/finance tidak menunggu platform lewat `depends_on`, hanya postgres — retry menutup selisih itu). **Darurat:** `STORAGE_ALLOW_ENV_FALLBACK=1` mengizinkan fallback env di produksi (log PERINGATAN KERAS); cabut setelah platform pulih.
- **Uji koneksi** (tombol di dasbor / `POST …/integrations/storage/test`): PUT objek kecil di `_rave-probe/`, HEAD, GET, DELETE, dan pembuatan presigned PUT; menyebut langkah yang gagal tanpa membocorkan kunci/host. Jalankan sebelum restart.
- **Pergantian driver** (local→s3, s3→local, atau ganti bucket/endpoint) wajib alasan dan menampilkan daftar langkah migrasi; migrasi TIDAK dijalankan otomatis: `npm run storage:migrate` sebelum local→s3; `npm run storage:hydrate` + `UPLOAD_CACHE_EVICT=0` sebelum s3→local (bagian di bawah).
- **Keamanan:** produksi wajib `https://` dan host publik (alamat privat/loopback/link-local/metadata, termasuk bentuk IPv6 yang menyematkan IPv4, ditolak saat simpan, saat uji, dan pada setiap koneksi catalog/finance ke endpoint dasbor — pengecekan dilakukan pada hasil DNS yang sama dengan yang dihubungi, sehingga DNS rebinding tertutup); `http://` hanya di development. Bucket di jaringan privat (mis. MinIO internal) hanya lewat env operator, bukan dasbor. Uji koneksi: satu probe sekaligus (429 bila sedang berjalan). Hanya Super Admin.
- Mengganti `INTEGRATIONS_KEY`/`KYC_KEY` membuat secret tersimpan tak terbaca → isi ulang di dasbor sebelum restart berikutnya, atau catalog/finance gagal start (gagal-tertutup).

**Yang TIDAK ikut bucket (tetap di disk lokal), apa pun driver-nya:** kontrak PDF booking (`CONTRACT_DIR`), branding (`BRANDING_DIR`), live HLS (`LIVE_DIR`, sementara), varian gambar/spektrum/artefak offline (cache), dan backup (dump DB, cermin off-site). Volume yang **wajib dibackup**: `storage` (memuat kontrak dan branding — tidak ada salinan lain di bucket) dan `invoices` (bila `STORAGE_DRIVER=local`; dengan `s3` invoice ada di prefiks `invoices/` bucket, backup bucket menjadi wajib). Berganti ke `s3` TIDAK berarti volume `storage` boleh dibuang.
**Avatar** (foto profil, data pribadi UU PDP Pasal 56) tidak ikut migrasi secara bawaan. Untuk bucket Dahono Jakarta (data tetap di Indonesia) dianjurkan menyertakannya: `npm run storage:migrate -- --include-avatars --pdp-basis-recorded` (setelah dasar lokasi data dicatat).
**CORS bucket (pengingat wajib):** unggah langsung dari peramban memakai presigned `PUT` — atur CORS di sisi vendor: izinkan origin web RAVE, metode `PUT` (dan `GET`/`HEAD`), header `Content-Type`, expose `ETag`. Tanpa ini unggah langsung gagal dan klien jatuh ke jalur lewat server (`upload_url`). "Uji koneksi" dasbor TIDAK menguji CORS.
**CSP web (sama wajibnya):** isi `RAVE_CSP_CONNECT_SRC` di `.env.production` dengan origin bucket (skema + host, tanpa path; sama dengan `S3_PUBLIC_ENDPOINT`), lalu buat ulang container web. Tanpa ini browser memblokir `PUT` ke bucket walau CORS sudah benar.

#### Migrasi berkas lama ke bucket (tahap 2a) — `npm run storage:migrate`

Skrip `scripts/storage-migrate.ts` menyalin berkas upload lama dari `UPLOAD_DIR` ke `uploads/<nama>` di bucket lewat adapter yang sama dengan catalog
(netral vendor, tanpa dependensi baru). Dijalankan dari checkout repo yang punya `node_modules` (mesin dev/CI atau container catalog; bukan wajib di VPS)
dengan env `STORAGE_DRIVER=s3` + `S3_*` yang sama dengan produksi (kredensial tidak pernah dicetak). **Tidak menghapus berkas lokal.**

Urutan (jangan lompati):
1. `npm run storage:migrate -- --check` — PUT/HEAD/GET/DELETE objek uji di `_preflight/`; `bash scripts/prod-preflight.sh` menjalankan uji yang sama otomatis bila `STORAGE_DRIVER=s3` (butuh `tsx`; bila tak ada, dilewati dengan peringatan).
2. `npm run storage:migrate -- --dry-run --dir <UPLOAD_DIR>` — laporan: berkas dipindai, akan dipindah, dilewati, konflik. Respons 403 membuat laporan berstatus gagal (izin/kredensial salah; hasil "tidak ada" tidak dapat dipercaya).
3. Migrasi: `npm run storage:migrate -- --dir <UPLOAD_DIR> [--prefix <awalan>] [--concurrency 2]` (aman dihentikan dengan Ctrl-C lalu diulang). Tiap berkas diverifikasi setelah unggah (HEAD: ukuran + ETag=MD5 bila tersedia).
4. Ulangi langkah 3 — harus melaporkan `dipindah: 0`, semua `dilewati`, `gagal: 0` (idempoten). Bandingkan jumlah/ukuran dengan tabel `uploads` (`completed_at IS NOT NULL`).
5. Pasca-migrasi, jalankan sekali lagi tepat sebelum pergantian driver (menangkap upload yang masuk selama jendela migrasi), lalu set `STORAGE_DRIVER=s3` + restart catalog (jendela sepi). Rollback: `STORAGE_DRIVER=local` + restart.
6. Volume lokal DIPERTAHANKAN sebagai cadangan sampai drill pemulihan dari bucket lulus. `--delete-local` sengaja belum ada (ditolak dengan pesan); penghapusan lokal = langkah terpisah di tahap berikutnya setelah verifikasi + drill.

**Avatar = data pribadi (UU PDP Pasal 56) — tidak ikut secara bawaan.** Foto profil (`purpose='avatar'`) tersimpan di `UPLOAD_DIR` yang sama dan tak bisa dibedakan dari nama berkas,
maka skrip membaca daftarnya dari `catalog.uploads` (baca-saja, `DATABASE_URL` wajib; tanpa itu → ditolak, exit 2) dan mengecualikannya (laporan `avatar dilewati`/`avatars_skipped`).
`--include-avatars` hanya setelah keputusan lokasi data (Legal); ke endpoint non-loopback wajib disertai `--pdp-basis-recorded` (dasar transfer sudah dicatat). Berkas KYC tidak ditulis ke
`UPLOAD_DIR` (iam tidak menulis berkas; finance menulis invoice PDF permanen ke `INVOICE_DIR` = `/data/invoices` pada volume bernama **`invoices`** (finance TIDAK memasang volume `storage`; sidecar backup off-site memasangnya `:ro` di `/invoices` (terpisah dari `/data`) dan `offsite.sh` mencerminkannya ke `storage/current/invoices`; folder kosong `invoices/` di volume `storage` — sisa mountpoint manual 2026-12-20 — tidak dipakai lagi dan aman dibiarkan atau dihapus kapan saja) atau prefiks `invoices/` bucket bila `STORAGE_DRIVER=s3` — untuk S3, batasi kredensial finance ke prefiks `invoices/` atau pakai bucket terpisah; `invoices/` TIDAK boleh dibersihkan (retensi permanen); kontrak booking di `CONTRACT_DIR`, branding di `BRANDING_DIR` — tidak tersentuh skrip).
**https dipaksa** pada `S3_ENDPOINT`/`S3_PUBLIC_ENDPOINT` (tanpa bergantung `NODE_ENV`); `http://` hanya untuk loopback atau `--allow-insecure`; URL berisi `user:pass@` ditolak.
**`--overwrite`**: pada migrasi nyata wajib `--yes`, mencetak jumlah objek yang akan ditimpa lebih dulu, dan melaporkan `ditimpa`. **Aktifkan versioning bucket sebelum `--overwrite`** (timpaan tak bisa dibatalkan tanpa versi lama); pratinjau dengan `--dry-run --overwrite`.
Pakai kunci khusus migrasi, terpisah dari kunci aplikasi: hanya Put/Get/Head/Delete di prefiks `uploads/` dan `_preflight/` bucket itu, bucket privat; cabut setelah migrasi selesai. Pesan galat jaringan menyamarkan host/IP; nama berkas yang dicetak dibersihkan dari karakter kontrol.

Aturan skrip: hanya berkas tingkat atas `UPLOAD_DIR` (nama upload datar). Dilewati: subdirektori (`variants/`, `spectrum/`), artefak offline `ofl-*`/`*.rofl`, `*.part`, berkas tersembunyi — semuanya tetap lokal (ADR-0006).
Berkas yang sudah ada di bucket dengan ukuran dan MD5 sama dilewati; bila ETag bukan MD5 (multipart/SSE-KMS) hanya ukuran yang dibandingkan dan jumlahnya dilaporkan. Nama sama tetapi ukuran/isi berbeda = **konflik**: dilaporkan gagal dan TIDAK ditimpa
(`--overwrite --yes` hanya bila berkas lokal yang benar). Kode keluar 0 = bersih; 1 = ada gagal/403/belum selesai; 2 = salah konfigurasi/opsi. Opsi lain: `--json`, `--verbose`, `--allow-insecure`. `--concurrency` harus bilangan bulat positif. Preflight menjalankan `--check` dengan timeout 150 dtk (rc 124 = kemungkinan timeout/jaringan) dan kredensial hanya lewat env, bukan argv.
Beban: aliran per berkas (tanpa buffering penuh), konkurensi bawaan 2 (maks 8) — RAM kecil; hitung MD5 membaca berkas dua kali, jalankan di luar jam sibuk bila disk VPS dipakai bersama Danantrex.

### Skala

- Service stateless dapat direplikasi (`docker compose up -d --scale catalog=2`); rate limit & pengaturan sudah
  berbagi state lewat Postgres. Live butuh `LIVE_DIR` bersama + `LIVE_INTERNAL_URL` per replika (docs/ARCHITECTURE.md §6).
- Melampaui satu host: image yang sama dapat dipakai di Kubernetes (probe `/healthz` & `/readyz`, SIGTERM graceful).
