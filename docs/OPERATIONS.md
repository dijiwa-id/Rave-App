# Operasional RAVE — Monitoring, Alert & Uji Beban

Menjawab dua kriteria go-live BRD §15.1: **"Monitoring uptime dan alert disk/database aktif"** dan
**"Uji beban endpoint pemutaran dan checkout tiket"**. Tanpa dependensi baru: kedua skrip memakai Node 22 bawaan
(`fetch`, `statfs`, `parseEnv`) + `pg` yang sudah ada di monorepo.

| Perintah | Fungsi |
| --- | --- |
| `npm run monitor` | sekali periksa stack dev (`./rave start`, gateway :8080) |
| `npm run monitor:prod` | sekali periksa stack produksi (`docker-compose.prod.yml` + `.env.production`, web `WEB_BIND`) |
| `npm run monitor -- --watch 60` | periksa tiap 60 dtk (tmux/systemd); alert hanya saat status berubah |
| `npm run monitor -- --json` | satu baris JSON per putaran (untuk pengumpul log) |
| `npm run monitor -- --test-alert` | kirim SATU alert uji ke semua kanal (email SMTP/Resend, webhook) |
| `npm run monitor:channels` | tampilkan kanal alert aktif (tersamar), tanpa mengirim |
| `sudo scripts/install-monitor.sh install\|test\|run\|status` | pasang & periksa systemd timer di VPS (§2.3) |
| `npm run loadtest:playback -- --vus 10 --duration 30s` | uji beban pemutaran |
| `npm run loadtest:checkout -- --vus 10 --duration 30s` | uji beban checkout tiket + verifikasi tidak oversell |
| `npm run loadtest:browse -- --vus 10 --duration 30s` | uji beban baca (beranda, pencarian, rilis, event) |

> Selalu `source ~/.rave/env.sh` lebih dulu di mesin dev WSL (Node/Postgres user-local, shim `docker`).

## 1. Apa yang dipantau (`scripts/monitor.ts`)

| Pemeriksaan | Sumber | WARN | CRITICAL |
| --- | --- | --- | --- |
| `http.healthz` | `GET /healthz` (gateway; di prod: nginx web) | latensi ≥ 800 ms | tidak terjangkau / bukan 200 / ≥ 3000 ms |
| `http.status` | `GET /v1/status` → `ok` | latensi ≥ 800 ms | `ok: false` / tidak terjangkau |
| `version.drift` | `version_drift` di `/v1/status` | daftar tidak kosong (deploy setengah jalan) | – |
| `svc.<nama>` | per service dari `/v1/status` (`/readyz`) | readyz ≥ 800 ms | readyz gagal |
| `http.web` (prod) | `GET /` (index.html dari nginx) | – | bukan 200 |
| `pg.connect` | koneksi + `SELECT 1` | ≥ 800 ms | gagal terhubung |
| `pg.connections` | `pg_stat_activity` vs `max_connections` | ≥ 70 % | ≥ 90 % |
| `pg.size` | `pg_database_size` | info | – |
| `pg.long_tx` | transaksi terbuka tertua | ≥ 300 dtk | – |
| `bus.outbox` | baris `<schema>.outbox` belum terbit (umur tertua) | ≥ 120 dtk | ≥ 900 dtk |
| `bus.dead_letters` | `bus.dead_letters` (24 jam terakhir, belum di-retry) | > 0 | – |
| `disk.storage` | dev: `statfs` folder `storage/` (atau `UPLOAD_DIR`); prod: `statfs /data` di container `platform` | bebas ≤ 20 % | bebas ≤ 10 % |
| `disk.pgdata` | dev: `SHOW data_directory` (`~/.rave/pgdata`); prod: `df` di container `postgres` | bebas ≤ 20 % | bebas ≤ 10 % |
| `backup.age` | terbaru dari berkas `*.sql.gz` di folder backup **atau** `platform.backups` (COMPLETED) | ≥ 26 jam | ≥ 50 jam / belum ada backup |

Kode keluar: `0` OK/WARN, `1` WARN bila `--strict`, `2` CRITICAL — cocok untuk cron, `systemd OnFailure=`, Nagios/Icinga.

Koneksi DB: dev memakai `DATABASE_URL` dari `.env`; prod memakai `DATABASE_URL` dari `.env.production` bila ada (DB
terkelola), selain itu `postgres://rave:$POSTGRES_PASSWORD@127.0.0.1:$PROD_PG_PORT/rave` (port Postgres compose yang
hanya terikat ke 127.0.0.1). Nilai env dibaca ke memori saja, **tidak pernah dicetak**. Override: `MONITOR_DATABASE_URL`.

Untuk DB terkelola (RDS/Cloud SQL) `disk.pgdata` dilewati — pasang alarm disk/koneksi di konsol penyedia.

### Ambang (env)

| Env | Default | | Env | Default |
| --- | --- | --- | --- | --- |
| `MONITOR_LATENCY_WARN_MS` | 800 | | `MONITOR_LATENCY_CRIT_MS` | 3000 |
| `MONITOR_DISK_WARN_PCT` (bebas) | 20 | | `MONITOR_DISK_CRIT_PCT` (bebas) | 10 |
| `MONITOR_PG_CONN_WARN_PCT` | 70 | | `MONITOR_PG_CONN_CRIT_PCT` | 90 |
| `MONITOR_BACKUP_WARN_HOURS` | 26 | | `MONITOR_BACKUP_CRIT_HOURS` (0 = matikan) | 50 |
| `MONITOR_OUTBOX_WARN_SEC` | 120 | | `MONITOR_OUTBOX_CRIT_SEC` | 900 |
| `MONITOR_TX_WARN_SEC` | 300 | | `MONITOR_TARGET` | gateway dev / `WEB_BIND` prod |

Ambang backup mengikuti jadwal bawaan `storage.backup_interval_hours = 24` (lihat docs/DEPLOYMENT.md *Backup & pemulihan*);
sesuaikan bila interval diubah. Path lain: `MONITOR_STORAGE_DIR`, `MONITOR_BACKUP_DIR`, `MONITOR_PGDATA_DIR`,
`MONITOR_ENV_FILE`.

## 2. Alert, penjadwalan & uptime eksternal

Dua lapis yang saling menutup titik buta:

| Lapis | Di mana | Apa | Bila lapis ini mati |
| --- | --- | --- | --- |
| `rave-monitor` (systemd timer, tiap 5 mnt) | di VPS | semua pemeriksaan §1 (status, DB, outbox, dead letter, disk, backup) → email/webhook | uptime eksternal tetap jalan |
| Uptime eksternal (GitHub Actions, tiap ~10 mnt) | di luar VPS | `GET /v1/status` lewat Cloudflare → workflow merah → email GitHub (+ email/webhook opsional) | monitor VPS tetap jalan |

Opsional: `MONITOR_HEARTBEAT_URL` (healthchecks.io / Better Stack heartbeat) memberi tahu bila **timer monitor sendiri** berhenti.

### 2.1 Kanal alert

Kanal utama = **email**; webhook boleh ditambahkan. Monitor mengirim **langsung** (bukan lewat service notification
RAVE — alert justru dibutuhkan saat service mati). Semua kanal yang dikonfigurasi menerima pesan yang sama.

| Env | Fungsi |
| --- | --- |
| `ALERT_EMAIL_TO` | penerima (pisah koma) — mengaktifkan kanal email |
| `ALERT_EMAIL_FROM` | pengirim (default: user SMTP bila berupa alamat email, selain itu `EMAIL_FROM`). Gmail: alamat akun itu sendiri |
| `ALERT_SMTP_URL` | `smtps://user:pass@host:465` (TLS langsung) atau `smtp://user:pass@host:587` (STARTTLS). User/pass di-URL-encode (`@`→`%40`, spasi→`%20`) |
| `ALERT_SMTP_HOST/PORT/USER/PASS/SECURE` | alternatif tanpa URL-encode |
| `ALERT_EMAIL_PROVIDER` | `auto` (default: SMTP bila ada, selain itu Resend) \| `smtp` \| `resend` |
| `RESEND_API_KEY` / `ALERT_RESEND_API_KEY` | Resend HTTP API (dibaca juga dari `.env.production`) |
| `ALERT_WEBHOOK_URL` (+ `ALERT_WEBHOOK_FORMAT`, `ALERT_TELEGRAM_CHAT_ID`) | webhook: Slack/Discord/Telegram dikenali dari host, lainnya JSON generik |

**Penyedia email sebelum vendor platform siap (#28 / GO-LIVE-AUDIT D1).** Selama `EMAIL_PROVIDER=log` di produksi,
Resend belum bisa dipakai (domain pengirim belum terverifikasi). Yang langsung jalan: **SMTP akun email biasa dengan
App Password** — Gmail: aktifkan 2FA → <https://myaccount.google.com/apppasswords> → buat sandi aplikasi "RAVE
monitor" (16 huruf) → `ALERT_SMTP_URL=smtps://akun%40gmail.com:<16hurufTanpaSpasi>@smtp.gmail.com:465`,
`ALERT_EMAIL_FROM=akun@gmail.com`. Provider lain setara (Zoho `smtp.zoho.com:465`, Outlook `smtp.office365.com:587`
— beberapa tenant mematikan SMTP AUTH). Setelah #28 selesai: ganti ke `ALERT_EMAIL_PROVIDER=resend` dengan
`ALERT_EMAIL_FROM` dari domain terverifikasi.

Keamanan: sertifikat server SMTP selalu diverifikasi; kredensial tidak pernah dikirim tanpa TLS (kecuali ke relay
loopback, mis. postfix lokal); URL webhook, password SMTP & API key disamarkan dari semua keluaran (`***`), deskripsi
kanal hanya menampilkan host & alamat tersamar (`d***@gmail.com`). Isi alert hanya nama pemeriksaan, level, dan detail
§1 (tidak memuat env).

Contoh email:

```
Subject: [RAVE ALERT] prod CRITICAL: http.status, svc.catalog (<host>)

[RAVE ALERT] prod CRITICAL: http.status, svc.catalog (<host>)

Ada masalah yang perlu ditindaklanjuti.

- [CRITICAL] http.status: ok=false — service down: catalog
- [CRITICAL] svc.catalog: readyz gagal (4 ms)
- target http://127.0.0.1:8081

Waktu   : 2026-11-23T02:40:31.093Z
Dikirim : <host> (prod)
Runbook : docs/OPERATIONS.md §2 "Menindaklanjuti alert"
```

Subjek: `[RAVE ALERT] …` (masalah), `[RAVE PULIH] …` (pulih), `[RAVE UJI] …` (uji). Buat filter email pada awalan
`[RAVE ALERT]` agar tidak masuk Spam/Promosi. Webhook generik menerima `POST` JSON
`{ text, content, subject, source: "rave-monitor", kind, env, level, target, host, at, checks: [WARN/CRITICAL] }`
(`text` untuk Slack/Mattermost/Google Chat, `content` untuk Discord).

### 2.2 Anti-spam

- Dikirim saat **daftar masalah berubah**, saat **pulih**, dan pengingat tiap `ALERT_REPEAT_MIN` (default 60) selama
  masalah yang sama masih ada. State di `MONITOR_STATE_FILE` (unit: `/var/lib/rave-monitor/state.json`).
- **WARN** baru dikirim setelah terlihat `ALERT_WARN_CONFIRM_RUNS` putaran berturut-turut (unit: 2 = ±10 mnt) —
  meredam latensi yang naik-turun di VPS 2 GB. **CRITICAL selalu langsung**.
- `ALERT_MIN_LEVEL=CRITICAL` mematikan alert WARN sama sekali.
- Cukup satu kanal berhasil → dianggap terkirim (tidak mengulang ke kanal yang sudah menerima). Kanal yang gagal
  dicatat di log (`! alert email gagal: …`). Bila semua kanal gagal, dicoba lagi pada putaran berikutnya.

Kode keluar tetap `0` OK/WARN, `2` CRITICAL → unit `rave-monitor.service` berstatus *failed* saat CRITICAL
(terlihat di `systemctl --failed`); alert sudah dikirim oleh monitor sendiri.

### 2.3 Penjadwalan di VPS (systemd timer)

Berkas: `infra/systemd/rave-monitor.service` + `rave-monitor.timer` (templat), `infra/systemd/monitor.env.example`,
dipasang oleh `scripts/install-monitor.sh` (idempoten; `--dry-run` mencetak unit hasil render & semua langkah tanpa
menulis apa pun).

| Aspek | Nilai |
| --- | --- |
| Jadwal | `OnCalendar=*:0/5`, `RandomizedDelaySec=30`, `Persistent=true` (putaran terlewat dijalankan saat boot) |
| User | non-root, default pemilik direktori repo (`--user`), + `SupplementaryGroups=docker` untuk `docker compose exec` |
| Env | `MONITOR_ENV_FILE=<repo>/.env.production` **dibaca** monitor (tidak disalin/diekspor); secret alert di `/etc/rave/monitor.env` (root:root 0600, dibaca systemd sebelum turun hak) |
| Sumber daya | ±90 MB RSS, ±2 dtk per putaran; `MemoryHigh=192M`, `MemoryMax=256M`, `CPUQuota=50%`, `Nice=10`, IO idle, `--max-old-space-size=96` |
| Pengerasan | `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full`, `ProtectKernel*`, `ProtectControlGroups` |
| Log | journald (`journalctl -u rave-monitor`), rotasi oleh journald |

Prasyarat host: Node ≥ 20.12 (disarankan 22) dan `node_modules` repo berisi `tsx` + `pg` (`npm ci` sekali; dampak
disk ±beberapa ratus MB, RAM nol di luar putaran). Pemeriksaan prasyarat ada di skrip instalasi.

```bash
cd <repo>                                             # direktori repo di VPS (yang memuat .env.production)
sudo scripts/install-monitor.sh install --dry-run     # lihat rencana: unit, path, user, berkas yang ditulis
sudo scripts/install-monitor.sh install               # pasang + enable --now timer (aman diulang)
sudoedit /etc/rave/monitor.env                        # isi ALERT_EMAIL_TO/FROM + ALERT_SMTP_URL
sudo scripts/install-monitor.sh test                  # kirim SATU alert uji (env persis seperti unit)
sudo scripts/install-monitor.sh run                   # satu putaran nyata sekarang + 40 baris log
scripts/install-monitor.sh status                     # jadwal berikut, hasil terakhir, log 30 baris
sudo scripts/install-monitor.sh uninstall             # lepas unit (monitor.env & state dibiarkan)
```

Padanan: `scripts/prod.sh monitor-install|monitor-test|monitor-run|monitor-status|monitor-uninstall`.
Mengubah jadwal/batas: edit templat di repo → jalankan ulang `install` (hanya berkas yang berubah ditulis). Mengubah
secret/ambang: edit `/etc/rave/monitor.env` — berlaku di putaran berikutnya tanpa reload.

**Tanpa systemd** (jarang di VPS): `install` keluar dengan kode 3 dan mencetak baris `/etc/cron.d/rave-monitor`
pengganti (tiap 5 mnt, `nice`, log ke `~/rave-monitor.log`; `monitor.env` harus bisa dibaca user monitor).

### 2.4 Menindaklanjuti alert

Langkah pertama untuk semua alert: `ssh <vps> 'sudo rave-deploy status'` dan `scripts/install-monitor.sh status`.
Bila penyebabnya deploy terbaru → **rollback dulu** (`rave-deploy` / `scripts/prod.sh rollback <versi>`), diagnosa kemudian.

| Pemeriksaan | Arti | Tindakan |
| --- | --- | --- |
| `http.healthz` / `http.web` CRITICAL | nginx web tidak menjawab di `WEB_BIND` | `rave-deploy status`; `rave-deploy logs web`; container restart loop → cek `docker inspect` OOMKilled, `free -m` |
| `http.status` / `svc.<nama>` CRITICAL | gateway hidup tetapi service gagal `/readyz` | `rave-deploy logs <service>`; OOM (`docker stats --no-stream`, batas di override compose VPS); DB down → lihat `pg.connect` |
| latensi WARN (`http.*`, `svc.*`, `pg.connect` ≥ 800 ms) | VPS tertekan | `free -m` (swap tinggi?), `docker stats --no-stream`, proses Danantrex; bila tidak membaik → kurangi beban / naikkan RAM |
| `version.drift` WARN | deploy setengah jalan | selesaikan atau rollback deploy; jangan dibiarkan |
| `pg.connect` CRITICAL | Postgres tidak bisa dihubungi | `rave-deploy logs postgres`; disk penuh? (`disk.pgdata`); restart postgres hanya setelah penyebab jelas |
| `pg.connections` WARN/CRITICAL | koneksi mendekati `max_connections` | cari service yang bocor koneksi (`pg_stat_activity` per `application_name`); restart service itu |
| `pg.long_tx` WARN | transaksi menggantung ≥ 5 mnt | `SELECT pid, application_name, state, now()-xact_start FROM pg_stat_activity …`; `pg_cancel_backend(pid)` bila jelas macet |
| `bus.outbox` WARN/CRITICAL | event tidak terbit (pembayaran → PAID, notifikasi, dsb. tertahan) | log service pemilik schema di detail; restart service itu; pantau umur turun |
| `bus.dead_letters` WARN | consumer gagal memproses event 24 jam terakhir | Super Admin → Dead letter: baca galat, perbaiki penyebab, *retry* |
| `disk.storage` / `disk.pgdata` WARN/CRITICAL (bebas ≤ 20 % / ≤ 10 %) | disk hampir penuh | `df -h`, `docker system df`; aman: `docker image prune` (image lama, setelah deploy sukses), cache varian gambar `<UPLOAD_DIR>/variants`; **jangan** hapus volume/backup tanpa izin |
| `backup.age` WARN/CRITICAL | backup terakhir > 26 / > 50 jam | `rave-deploy logs platform` (job backup), `scripts/prod.sh backup`; setelah pulih jalankan `npm run prod:backup-verify` |
| `monitor` CRITICAL "monitor gagal" | skrip monitor sendiri galat | `journalctl -u rave-monitor -n 50`; biasanya `node_modules` hilang setelah `git clean` → `npm ci` |
| uptime eksternal TURUN tetapi monitor VPS diam | host/Cloudflare/tunnel bermasalah, atau VPS mati | `systemctl status cloudflared`; dasbor Cloudflare; konsol penyedia VPS |

Setelah insiden: catat kronologi & akar masalah (postmortem tanpa menyalahkan), tindakan pencegahan sebagai issue.

### 2.5 Uji alert & pemecahan masalah

- `npm run monitor:channels` / `scripts/monitor.ts --channels` — kanal aktif (tersamar), tanpa mengirim.
- `sudo scripts/install-monitor.sh test` — satu alert uji `[RAVE UJI] prod uji alert dari <host>`; keluar ≠ 0 bila
  ada kanal gagal, dengan alasan per kanal:

| Pesan | Penyebab |
| --- | --- |
| `SMTP AUTH ditolak: 535 …` | password salah / bukan App Password / 2FA belum aktif |
| `ETIMEDOUT` / `ECONNREFUSED` ke SMTP | penyedia VPS memblokir port SMTP keluar — coba 587 ↔ 465, atau minta buka blokir |
| `server SMTP tidak menawarkan STARTTLS` | pakai `smtps://…:465` |
| `email TIDAK AKTIF (…)` di `--channels` | `ALERT_EMAIL_FROM` atau penyedia (SMTP/Resend) belum di-set |
| `Resend HTTP 403` | domain pengirim belum terverifikasi di Resend (#28) |
| email tidak muncul padahal `SMTP 250` | cek Spam; buat filter `[RAVE ALERT]`/`[RAVE UJI]` → jangan pernah ke Spam |

Uji jalur masalah → pulih tanpa menyentuh layanan (state terpisah agar tidak mengganggu dedup timer):

```bash
cd <repo>
sudo -u <user> env MONITOR_STATE_FILE=/tmp/rave-mon-uji.json MONITOR_BACKUP_WARN_HOURS=0.01 \
  ALERT_SMTP_URL='…' ALERT_EMAIL_TO='…' npm run -s monitor:prod     # → email [RAVE ALERT] prod WARN: backup.age
sudo -u <user> env MONITOR_STATE_FILE=/tmp/rave-mon-uji.json \
  ALERT_SMTP_URL='…' ALERT_EMAIL_TO='…' npm run -s monitor:prod     # → email [RAVE PULIH] …
```

(Nilai `ALERT_*` di shell masuk riwayat shell — awali perintah dengan spasi atau hapus riwayatnya; cara normal adalah
`sudo scripts/install-monitor.sh test`.)

### 2.6 Uptime eksternal — GitHub Actions (`.github/workflows/uptime.yml`)

Dipilih karena tanpa server/akun tambahan dan konfigurasinya ada di repo. Tiap ~10 mnt: `curl --max-time 15` ke
`RAVE_STATUS_URL`, sehat = HTTP 200 **dan** `"ok": true`, 3 percobaan berjeda 20 dtk sebelum dinyatakan turun.

- **Turun** → workflow **gagal** → GitHub mengirim email "Run failed: Uptime" (kanal utama, tanpa secret).
- **Opsional**: email/webhook sendiri hanya saat status **berubah** (turun / pulih), ditentukan dari kesimpulan run
  sebelumnya — butuh secret `ALERT_EMAIL_TO` + `ALERT_EMAIL_FROM` + `ALERT_SMTP_URL` (dan/atau `ALERT_WEBHOOK_URL`).
- `workflow_dispatch`: `test_alert` (kirim satu alert uji), `simulate_down` (workflow merah tanpa menyentuh server →
  menguji email GitHub; run terjadwal berikutnya yang sehat mengirim "pulih").

Pengaturan (sekali): repo → Settings → Secrets and variables → Actions → **Variables**: `RAVE_STATUS_URL` =
`https://<domain>/v1/status`; **Secrets** (opsional) seperti di atas. Notifikasi akun GitHub pemilik (dijiwa-id):
<https://github.com/settings/notifications> → **Actions** → centang **Email** dan **Only notify for failed workflows**.
Email kegagalan workflow terjadwal dikirim ke **pengguna yang terakhir mengubah baris `cron`** di workflow — pastikan itu
akun yang dipantau.

Batasan (diterima secara sadar):

- Cron GitHub **tidak presisi**: run bisa telat 5–30 mnt atau sesekali terlewat saat beban tinggi → deteksi nyata
  10–40 mnt. Untuk deteksi ≤ 1–5 mnt tambahkan UptimeRobot / Better Stack gratis (monitor *Keyword* ke
  `https://<domain>/v1/status`, keyword `"ok":true`, interval 5 mnt, alert ke email).
- Workflow terjadwal **dinonaktifkan otomatis setelah 60 hari tanpa aktivitas repo** (repo publik); GitHub mengirim
  email peringatan sebelumnya. Aktifkan lagi di tab Actions → Uptime → *Enable workflow*.
- Email GitHub dikirim **per run gagal** (±tiap 10 mnt selama gangguan); alert ALERT_* hanya saat berubah.
- Memakai menit Actions (±1 mnt/run; repo publik gratis, privat ±4 300 mnt/bulan dari kuota).
- Bila Cloudflare *Bot Fight Mode*/WAF menantang runner GitHub, run akan merah palsu (HTTP 403) → buat aturan WAF
  *Skip* untuk path `/v1/status` (User-Agent `rave-uptime/1`).

## 3. Uji beban (`scripts/loadtest.ts`)

Generator beban berbasis `fetch` bawaan: `--vus` virtual user berjalan paralel selama `--duration`, masing-masing
mengulang skenario dengan jeda `--think` ms. Hasil: p50/p95/p99/max per langkah, RPS, galat, **429 terpisah**, dan
PASS/WARN terhadap target BRD:

| Kelas langkah | Target p95 |
| --- | --- |
| API baca (`GET`) | < 200 ms |
| API tulis (`POST`) | < 500 ms |
| TTFA (time-to-first-audio) | < 1 s |

Galat = status ≥ 400 selain 429 dan selain penolakan bisnis yang wajar (409 tiket habis, 422 batas per akun — dicatat di
kolom `wajar`, latensinya di baris `langkah [409]`). Exit `1` bila ada galat/oversell (`--strict`: juga bila WARN).
`--out hasil.json` menyimpan semua angka.

### 3.1 Skenario

**playback** — per iterasi: `POST /v1/playback/sessions` → `GET stream_url` (302 ke media) → bila media di origin
yang sama, `GET` byte pertama (`Range: bytes=0-65535`) → `POST /v1/events/play` (start) → jeda → `POST
/v1/events/play` (progress, `played_ms` 15 000). TTFA = sesi + resolusi stream (+ byte pertama media lokal).
Progress sengaja di bawah ambang *qualified stream* (30 dtk) → **tidak menambah royalti / stream qualified**; yang
bertambah hanya `playback.sessions`, `play_events`, dan hitungan *starts* agregat artis. Lagu demo seed memakai nada WAV
lokal kecil dari catalog (`/v1/catalog/demo-audio/…`, tanpa internet); media di origin eksternal (data lama) tidak diambil kecuali `--fetch-media` (jangan membebani pihak ketiga).

**checkout** — membuat event uji `LOADTEST …` di org promotor demo (login `promotor@rave.id`), kuota `--quota`
(default VU×2, sengaja bisa habis agar perebutan kuota teruji), `max_per_account` 20. Per iterasi:
`POST /v1/ticketing/orders` (Idempotency-Key baru) → tiap order ke-3 dikirim ulang dengan key sama (harus order yang
sama + `Idempotent-Replayed: true`) → `POST /v1/finance/invoices/:id/simulate-pay` (sandbox) → polling
`GET /v1/ticketing/orders/:id` sampai `PAID` (`pay_to_PAID` = jalur asinkron finance → bus → ticketing).
Di akhir: verifikasi **terjual (server) ≤ kuota, sisa ≥ 0, PAID diamati klien ≤ kuota**, lalu event uji
**dibatalkan** → semua order PAID direfund otomatis lewat sandbox, reservasi dilepas (data tetap konsisten; event
`CANCELLED` tetap terlihat di dashboard promotor demo). `--event <id>` memakai event yang sudah ada (tidak
dibatalkan — inventori event itu benar-benar terjual!), `--keep-event` melewati pembatalan.
`simulate-pay` hanya ada di `NODE_ENV` dev, jadi checkout penuh hanya bisa diuji di dev/staging.

**browse** — `GET /v1/catalog/home`, `/v1/catalog/search?q=…`, `/v1/catalog/releases/:id`, `/v1/ticketing/events`.

### 3.2 Akun & login

Setiap VU memakai akun sendiri `loadtest-<n>@rave.test` (dibuat otomatis oleh login OTP pertama; `--accounts` untuk
prefix lain) agar bucket rate limit per akun tidak saling berbagi. Login dilakukan **sekali**: token disimpan di
`$TMPDIR/rave-loadtest-tokens-<host>.json` (mode 600) dan dipakai ulang / di-refresh pada eksekusi berikutnya.
Batas yang berlaku saat login: gateway kelas `otp` (`security.rate_limit_otp_per_minute`, default 10/menit per IP —
satu login = 2 permintaan) dan IAM `security.otp_max_per_window` per alamat. Skrip menunggu `Retry-After` dan
melaporkan `429 saat login`; login 30 akun baru ≈ 6 menit tanpa `--raise-limits`.

Target tanpa `dev_code` (produksi): `--tokens-file tokens.json` (array access token) atau `--anon` (playback/browse
anonim = pratinjau, bucket per IP).

### 3.3 Pengaman produksi

Default target = gateway dev (`http://127.0.0.1:${GATEWAY_PORT}`); alias `--target web` (:5173, lewat proxy Vite),
`--target prod` (:8088). Target selain gateway/web dev di loopback **ditolak** kecuali `--allow-prod`.

### 3.4 Rate limit selama uji

Semua uji dari satu IP/akun terkena rate limit gateway — itu perilaku yang benar, bukan galat aplikasi:

| Kelas | Batas | Kunci | Bisa diubah |
| --- | --- | --- | --- |
| umum | `security.rate_limit_per_minute` (600) | per akun (`sub`) / per IP anonim | Super Admin |
| `otp` (`/v1/auth/otp`, `/v1/auth/token`) | `security.rate_limit_otp_per_minute` (10) | per IP | Super Admin |
| `tix` (`POST /v1/ticketing/orders`, `POST …/orders/:id/refund`, dan gabung antrean `POST /v1/ticketing/events/:id/queue`; polling `GET` status order/antrean → bucket umum) | `security.rate_limit_ticket_orders_per_minute` (30; 5–600) | per akun | Super Admin |
| `hls`/`ingest` | 6000/menit | per akun/IP | tidak |

Menaikkan sementara untuk jendela uji:

1. Otomatis (dev): `--raise-limits` — login `superadmin@rave.id`, simpan nilai sekarang, `PUT /v1/admin/platform/settings`
   `{security.rate_limit_per_minute: 10000, security.rate_limit_otp_per_minute: 100, security.rate_limit_ticket_orders_per_minute: 600}` dengan alasan tercatat di riwayat
   pengaturan, lalu **mengembalikan nilai semula** saat selesai/Ctrl-C (berlaku real-time lewat `LISTEN rave_settings`).
2. Manual (staging/prod): Super Admin → Pengaturan → Keamanan → ubah *Rate limit umum* / *Rate limit endpoint OTP*,
   isi alasan "uji beban <tanggal>", jalankan uji, lalu kembalikan (riwayat pengaturan menunjukkan nilai sebelumnya).
   Jangan biarkan nilai uji aktif di luar jendela uji.

Respons 429 tetap dilaporkan di kolom `429`; VU menunggu `Retry-After` seperti klien sungguhan, sehingga latensi tidak
tercemar. Sampel `pay_to_PAID` yang polling-nya terkena 429 tidak diukur (dihitung terpisah).

## 4. Hasil terukur (2026-11-12)

Lingkungan: laptop dev WSL2 (Kali), semua 12 service Node via `./rave start`, Postgres 18 lokal
(`max_connections` 300), `BUS_DRIVER=pg`, rate-limit store memory. Klien di mesin yang sama → angka ini
**batas bawah kasar**, bukan kapasitas produksi; ulangi di staging dengan spesifikasi server produksi.

### 4.1 Monitor

| Stack | Hasil | Catatan |
| --- | --- | --- |
| dev (`npm run monitor`) | **CRITICAL** (exit 2), ±150–180 ms per putaran | semua service OK, `/v1/status` 38 ms, PG 95/300 koneksi, outbox & dead letter kosong, backup 21 jam; **`disk.storage` bebas 8,3 % (77 GB dari 931 GB) di drive D: (`/mnt/d`)** — temuan nyata, bukan bug skrip |
| prod-lokal (`npm run monitor:prod`) | **OK** (exit 0), ±1,5–2 dtk (termasuk 2× `docker compose exec`) | 11 service + web OK, PG 44/250, volume storage & pgdata bebas 92,9 %, backup 20,7 jam |
| alert | ✓ | `--test-alert`, alert CRITICAL, dedup putaran ke-2 (tidak terkirim ulang), alert pemulihan ✅ — diuji ke penerima webhook lokal |
| alert email + timer (2026-11-23) | ✓ | gateway tiruan + server SMTP tiruan (STARTTLS :587-gaya & TLS :465, AUTH PLAIN, sertifikat diverifikasi) + mock Resend: uji → CRITICAL → dedup → WARN tertunda 1/2 → WARN terkirim → pulih → diam; password salah & sertifikat tak tepercaya ditolak tanpa membocorkan secret; unit dirender lolos `systemd-analyze verify`, dijalankan sebagai transient unit (`MemoryMax=256M`): ±90 MB RSS; langkah shell workflow uptime diuji (turun/diam/pulih/uji) |

### 4.2 Uji beban (dev, gateway :8080)

**playback, 10 VU × 30 dtk, think 500 ms** — 2066 permintaan, 67,9 RPS, 0 galat, 0 × 429

| Langkah | n | p50 | p95 | p99 | Target | Hasil |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /v1/playback/sessions` | 519 | 17 | 78 | 115 | < 500 | PASS |
| `GET stream` (302) | 519 | 6 | 31 | 59 | < 200 | PASS |
| TTFA (sesi + stream) | 519 | 23 | 109 | 165 | < 1000 | PASS |
| `POST /v1/events/play` start | 519 | 13 | 45 | 101 | < 500 | PASS |
| `POST /v1/events/play` progress | 509 | 15 | 58 | 107 | < 500 | PASS |

**playback stres, 30 VU × 30 dtk, think 0, `--raise-limits`** — 10 852 permintaan, **359 RPS**, 0 galat, 0 × 429

| Langkah | p50 | p95 | p99 | max | Hasil |
| --- | --- | --- | --- | --- | --- |
| sessions | 82 | 175 | 248 | 326 | PASS |
| stream | 55 | 124 | 180 | 249 | PASS |
| TTFA | 139 | 278 | 390 | 515 | PASS |
| events start / progress | 71 / 75 | 150 / 164 | 229 / 224 | 331 / 311 | PASS |

**browse, 10 VU × 30 dtk, think 250 ms** — 3938 permintaan, 130 RPS, 0 galat: home p95 31 ms, search 34, release 31,
events 20 → semua PASS (< 200 ms).

**checkout, 10 VU × 30 dtk, kuota 1000, think 2000 ms** — 127 order, 0 galat, 7 × 429 (polling status, kelas `tix`),
tidak oversell, idempoten 42/42

| Langkah | n | p50 | p95 | p99 | Target | Hasil |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /v1/ticketing/orders` | 127 | 52 | 260 | 385 | < 500 | PASS |
| `POST …/simulate-pay` | 127 | 25 | 132 | 190 | < 500 | PASS |
| order replay (key sama) | 42 | 7 | 29 | 48 | < 500 | PASS |
| `GET /v1/ticketing/orders/:id` | 139 | 10 | 31 | 42 | < 200 | PASS |
| bayar → PAID (asinkron) | 126 | 340 | 525 | 972 | – | – |

**checkout perebutan kuota, 30 VU × 30 dtk, kuota 25, think 500 ms** — 25 terjual = kuota, sisa 0, 809 × 409
"habis", 30 × 429, **tidak oversell**, idempoten 8/8, 0 galat. `POST orders` sukses p50 595 / p95 **840 ms → WARN**
(order antre pada kunci baris `ticket_types` yang sama + panggilan sinkron ke finance); `GET order` p95 364 ms → WARN.

**checkout throughput, 30 VU × 60 dtk, kuota 2000, think 1000 ms** — 343 order PAID, tidak oversell, idempoten
111/111, 0 galat, 36 × 429. `POST orders` p50 63 / p95 **689** / p99 1065 ms → **WARN**; simulate-pay p95 184;
`GET order` p95 197.

Setelah semua uji: 4 event `LOADTEST …` berstatus `CANCELLED`, `sold = reserved = 0`, semua order PAID masuk
refund sandbox (`refund_status` → COMPLETED secara asinkron), `bus.dead_letters` kosong, `bus.outbox` kosong,
koneksi PG 105/300.

### 4.3 Kesimpulan & tindak lanjut

- Pemutaran: jauh di bawah target BRD bahkan pada 359 RPS (TTFA p95 278 ms). Belum mencakup byte media dari CDN —
  ulangi dengan `--fetch-media` setelah media produksi di object storage/CDN.
- Checkout: benar secara fungsional di bawah perebutan (tanpa oversell, idempotensi benar, tanpa 5xx). Sebelum #36
  tahap A, latensi `POST /v1/ticketing/orders` melewati target tulis 500 ms (p95 690–840 ms) saat ≥ 30 pembeli paralel
  pada satu kategori. Tahap A (#36): kunci baris `ticket_types` kini hanya dipegang di UPDATE bersyarat terakhir fase 1
  (batas per akun diserialkan advisory lock per akun; sisa kuota diperiksa dulu tanpa kunci → 409 murah); fase 2–3
  memakai data dari memori (tanpa SELECT join). Pengukuran ulang (dev, 30 VU, rate limit dinaikkan; median p95 dari 3 uji):

  | Skenario | Sebelum | Sesudah |
  | --- | --- | --- |
  | A perebutan (kuota 25, think 500) — `POST orders` p95 | 426 ms (112–597) | 228 ms (205–617) |
  | B throughput (kuota 2000, think 1000) — `POST orders` p95 | 264 ms (247–360) | 154 ms (149–185) |
  | `GET order` p95 (A / B) | 100 / 46 ms | 55 / 32 ms |

  Rentang A lebar karena hanya 25 order sukses per uji; ukur ulang di spesifikasi produksi sebelum event besar. Tahap B
  (waiting room/antrean) tetap diperlukan untuk lonjakan jauh di atas 30 pembeli paralel.
- Diagnosis latensi: handler order mencatat satu baris log `order.timing` (field JSON `wait_pool`, `p1`, `invoice`, `p3`,
  `pool_waiting`, `outcome`, dalam ms). Hasil dev: antre koneksi pool kecil (p50 ≤ 10 ms, antrean ≤ 11) → pool **bukan**
  penyebab dominan; `DB_POOL_MAX` (env per proses, default 6) tidak dinaikkan. Naikkan hanya bila `pool_waiting` konsisten
  > 0 dan `wait_pool` > 50 ms di produksi, dan pastikan total (service × `DB_POOL_MAX`) < `max_connections` PG.
- Batas `tix` kini pengaturan Super Admin (`security.rate_limit_ticket_orders_per_minute`); `--raise-limits` ikut
  menaikkannya sementara (600/mnt) lalu mengembalikannya.

## 5. Langkah pra-deploy migrasi

Runner migrasi (`packages/service-kit/src/db.ts` → `migrate`) menjalankan SEMUA berkas migrasi yang belum tercatat di
**satu transaksi** (kunci advisory global), dicatat per nama (bukan checksum). Akibatnya `CREATE INDEX CONCURRENTLY`
tidak bisa dipakai di berkas migrasi, dan `CREATE INDEX` biasa pada tabel besar mengunci tulis tabel itu selama indeks
dibangun (service menunggu saat start).

### 5.1 Unduhan offline P-7 — `playback/006_offline_plays.sql`

Migrasi ini membuat `qualified_user_played_idx` di `playback.qualified_streams` (tabel stream qualified — besar di
produksi). Agar start service tidak menahan tulis stream selama indeks dibangun, buat indeks **sebelum** deploy, di luar
transaksi; migrasi kemudian melewatinya (`IF NOT EXISTS`):

```sql
-- psql ke DB produksi, sebagai pemilik schema playback (di luar BEGIN/COMMIT)
CREATE INDEX CONCURRENTLY IF NOT EXISTS qualified_user_played_idx
  ON playback.qualified_streams (user_id, (coalesce(played_at, at)) DESC);
```

Catatan: ekspresi indeks mengacu kolom `played_at` yang baru ditambahkan migrasi yang sama — jalankan dulu
`ALTER TABLE playback.qualified_streams ADD COLUMN IF NOT EXISTS played_at timestamptz;` (hanya metadata, instan)
lalu perintah di atas. Bila `CONCURRENTLY` gagal di tengah, indeks tertinggal `INVALID` → `DROP INDEX CONCURRENTLY
playback.qualified_user_played_idx;` lalu ulangi. Tabel kecil (< ~1 juta baris) boleh langsung lewat migrasi.

Migrasi lain di rilis ini (iam `016_device_guards`, catalog `021_offline_key_id`, playback `007_offline_guards`) hanya
menambah kolom nullable, tabel baru, atau indeks di tabel kecil — aman di dalam transaksi migrasi.

### 5.2 Indeks kinerja — iam `019`, catalog `023`, live `005`

Tiga migrasi indeks murni (tanpa perubahan data). `iam.refresh_tokens` adalah satu-satunya yang bisa besar di produksi
(±1 baris/15 mnt per pengguna aktif, retensi 30+7 hari). Bila tabel itu > ~1 juta baris, buat indeksnya **sebelum**
deploy agar start iam tidak menahan rotasi token:

```sql
-- psql ke DB produksi (di luar BEGIN/COMMIT)
CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_tokens_user_idx ON iam.refresh_tokens (user_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS refresh_tokens_expires_idx ON iam.refresh_tokens (expires_at);
```

`catalog.releases` (`releases_live_date_idx`, parsial status LIVE) dan `live.streams` (`streams_not_ended_idx`, parsial
status ≠ ENDED) kecil — aman lewat migrasi.

### 5.3 Retensi `play_events` — playback `010` (#5)

Migrasi hanya menambah tabel kecil (`play_events_daily`, `royalty_closed`) dan view `play_events_monthly` — aman di
transaksi migrasi. Job `play-events-retention` (tiap 10 mnt) baru menghapus setelah playback menerima event
`finance.royalty.period_published`, yang terbit saat sebuah periode royalti **diterbitkan setelah deploy ini**. Periode
yang sudah PUBLISHED sebelum deploy tidak diumumkan ulang, jadi tanpa langkah tambahan penghapusan pertama menunggu
publish bulan berikutnya (aman — tidak ada data yang hilang, tabel hanya belum menyusut). Batas hapus = min(akhir periode
tertutup terakhir, now − `streaming.play_events_retention_days` (≥ 90)). Backlog pertama dihapus ±600 ribu baris/jam
(WAL & autovacuum naik sementara; ruang dipakai ulang, file tabel tidak mengecil tanpa `VACUUM FULL`/`pg_repack`).

### 5.4 Langganan Premium — finance `012_premium`, iam `020_premium`

Aman di transaksi migrasi: finance hanya membuat tabel baru (`premium_subscriptions`, `premium_orders`); iam menambah dua
kolom nullable tanpa default di `users` (`member_source`, `member_paid_until` — hanya metadata, instan) dan tabel baru
(`premium_applied`, `premium_trials`, `premium_trial_identities`, `student_verifications`, `duo_invites`). Tidak ada
backfill: akun Premium lama tetap `member_source = NULL` (diperlakukan sebagai pemberian manual).

Job baru: finance `premium-lifecycle` (tiap menit — kedaluwarsa checkout, tagihan perpanjangan
`subscription.renewal_reminder_days` sebelum akhir periode, tenggang `subscription.grace_days`, berakhir) dan iam
`premium-housekeeping` (tiap 15 mnt — undangan Duo kedaluwarsa, pengajuan pelajar yang tidak ditinjau 30 hari dibatalkan
dan buktinya dihapus). Penjualan tetap tertutup sampai Super Admin menyalakan `subscription.enabled`; Super Admin bisa
mencoba checkout/masa coba sebelum dibuka (uji pembayaran Midtrans sungguhan dengan nominal kecil, lalu refund manual).

Pemantauan & rekonsiliasi:
- `premium_subscriptions` berstatus `ACTIVE` dengan `current_period_end IS NULL` lebih dari ±5 menit = pembayaran sudah
  diterapkan finance tetapi balasan iam (`iam.user.member_changed` reason `SUBSCRIPTION`) belum diterima — periksa
  dead letter consumer iam `finance.premium.paid` / finance `iam.user.member_changed` di panel Event Bus. Akses pengguna
  tidak terganggu (iam sudah memperpanjang); hanya tagihan perpanjangan yang belum terjadwal.
- Jurnal: `revenue:subscription:premium` (DPP) + `liability:tax:ppn_out` (PPN keluaran, dipakai bersama RAVE Pro) per
  pembayaran. Pembayaran untuk tagihan yang sudah dibatalkan/diganti → `liability:refund:<pembayar>` + antrean refund
  (`/v1/admin/finance/refunds`).
- Kunci `KYC_KEY` dipakai untuk enkripsi bukti pelajar dan sidik masa coba — mengganti kunci membuat bukti yang masih
  menunggu tidak terbaca (tolak & minta unggah ulang) dan masa coba bisa diulang untuk email lama.


## Ruang tunggu penjualan tiket (#36 tahap B, ADR-0005)

Untuk konser berpermintaan tinggi. **Mati bawaan** — tidak ada perubahan perilaku sampai Super Admin menyalakannya.

| Pengaturan (Super Admin → Penjualan Tiket) | Default | Catatan |
| --- | --- | --- |
| `ticketing.waiting_room_enabled` | mati | Saklar utama + kill switch: mati = semua event tanpa antrean (termasuk yang dipaksa `on`). |
| `ticketing.waiting_room_quota_threshold` | 1000 (50–1.000.000) | Event mode `auto` aktif bila total kuota ≥ angka ini. |
| `ticketing.waiting_room_admit_per_minute` | 300 (10–10.000) | Laju izin masuk per event; job tiap 5 dtk mengizinkan ⌊laju×waktu/60⌋ (300 → 25). Sesuaikan dengan kapasitas payment gateway/finance. |
| `ticketing.waiting_room_admission_minutes` | 10 (2–30) | Masa berlaku giliran setelah diizinkan. |

Mode per event (`auto`/`on`/`off`): `PATCH /v1/admin/ticketing/events/:id/waiting-room` — izin `ticketing.manage` (Super Admin selalu; default peran Operasional); tercatat di audit log (`event.waiting_room.set`).

Runbook:
- **Darurat (antrean macet / salah konfigurasi):** matikan `ticketing.waiting_room_enabled` → gerbang terbuka seketika di semua replika; yang sudah punya order tidak terpengaruh.
- **Pantau:** log ticketing `ruang tunggu: pembeli diizinkan masuk` (event, jumlah) tiap tick; `order.timing`; ukuran antrean: `SELECT event_id, count(*) FILTER (WHERE admitted_at IS NULL) AS menunggu, count(*) FILTER (WHERE expires_at > now()) AS izin_aktif FROM ticketing.waiting_room_entries GROUP BY 1`.
- **Tidak ada yang masuk?** Cek: penjualan sudah dibuka (`sale_starts_at`), kuota belum habis, mode/ambang membuat ruang aktif, job `waiting-room-admit` berjalan (`waiting_rooms.updated_at` bergerak tiap ~5 dtk saat ada antrean).
- Uji beban: `ticketing/waiting-room.pg` (lonjakan 200 pembeli, tanpa oversell) dan e2e "Ruang tunggu".

**Izin `ticketing.manage`:** Super Admin selalu memilikinya; peran Operasional (OPS) mendapatkannya lewat default matriks. Tidak ada mekanisme merge untuk matriks peran yang **sudah tersimpan** (`access.role.OPS` yang pernah disimpan Super Admin menimpa default) — bila OPS tidak bisa membuka daftar/mengubah mode, beri izin "Kelola ruang tunggu penjualan tiket" di Admin → Peran & Akses. Daftar event + antrean: `GET /v1/admin/ticketing/events`.

## Observabilitas backend (#37 tahap 1)

Semua service (dan gateway) memakai `packages/service-kit`; fitur berikut dikendalikan env dan **mati secara bawaan**
(tanpa env: perilaku identik, tidak ada modul/koneksi tambahan). Env dibaca dari `.env.production` (`env_file`), jadi tidak
perlu mengubah compose. Perubahan env = `sudo rave-deploy` / restart service (butuh izin).

| Saklar | Efek |
|---|---|
| `SENTRY_DSN` | Laporan error 5xx, `unhandledRejection`, `uncaughtException` dikirim via klien envelope ringan (Sentry SaaS atau GlitchTip). 4xx tidak dilaporkan. Tag: `service`, `request_id`, `status`; `release` = versi build, `dist` = commit. |
| `METRICS_ENABLED=1` | `GET /metrics` (format Prometheus) di port tiap service. `METRICS_TOKEN` bila diset wajib dikirim di header `X-Metrics-Token: <token>` (pakai header ini untuk scraper; `Authorization: Bearer` hanya berlaku di service, di gateway Bearer diurai sebagai JWT dan ditolak 401). Tanpa token hanya peer socket privat/loopback (`req.socket.remoteAddress`, bukan XFF), kecuali `NODE_ENV=production`: tanpa `METRICS_TOKEN` endpoint ditolak (404) dan service mencatat peringatan. Respons `Cache-Control: no-store`. |
| `SENTRY_SEND_BODY=1` | Ikut mengirim body request (ter-scrub). Bawaan: body TIDAK dikirim. |
| `SENTRY_SCRUB_SALT` | Salt HMAC untuk hash email di laporan. Kosong = acak per proses (aman, tapi hash tidak bisa dikorelasikan antar restart/service). Isi nilai rahasia tetap bila ingin korelasi; jangan dibagikan ke vendor. |

> **Syarat aktivasi `SENTRY_DSN`:** jangan diaktifkan sebelum DPA dan region vendor ditetapkan. Catatan UU PDP: pengiriman ke
> vendor luar negeri = transfer lintas batas (perlu dasar hukum/perlindungan setara), masuk RoPA, tetapkan retensi event 30-90 hari,
> dan siapkan jalur hapus data. Alternatif: GlitchTip self-host (data tetap di server sendiri; perhatikan RAM VPS).

**Scrub (dijamin di `scrub.ts`, ada tes):** header hanya allowlist (Authorization/Cookie/Set-Cookie tidak pernah dikirim);
URL dilaporkan sebagai pola rute (bukan path asli, mis. token `/s/t/<id>`); query & body: kunci `password/otp/code/pin/token/secret/server_key/card/signature/api_key/...` → `[redacted]`;
kunci/teks berisi email → `email:<hmac10>` (salt per proses, atau `SENTRY_SCRUB_SALT`); JWT/Bearer, kredensial di URL (`scheme://user:pass@`), kunci vendor (Midtrans, Resend, Google, AWS, `sk_/pk_`), telepon `(+62|0)8..`, NIK 16 digit dan angka >= 10 digit di teks → redaksi; kunci PII (phone, nik, ktp, npwp, address, bank, rekening, kyc, dob, selfie…) → `[redacted]`; error Postgres hanya `pg:<kode> constraint=.. table=..` (tanpa pesan); body tidak dikirim bawaan; pengguna = id saja. Pada `uncaughtException` pelapor diberi maks 1 dtk untuk flush. Gateway juga melapor galat 5xx tak tertangani; kegagalan upstream 503/504 dilaporkan sejak tahap 2 (lihat bawah).

**Metrik utama** (label `service`): `rave_http_requests_total{method,route,status}` + `rave_http_request_duration_seconds` (histogram; `route` = pola,
404 tak terpetakan = `unmatched`, maksimum 2000 deret), `rave_eventloop_lag_{mean,p99,max}_seconds`, `rave_process_{resident_memory,heap_used,heap_total}_bytes`,
`rave_db_pool_{total,idle,waiting}`, `rave_metrics_series_dropped_total`, `rave_build_info`.

**Akses /metrics:** nginx web menjawab 404 untuk `/metrics` dan `/internal`; gateway tidak merutekannya (hanya prefix di `ROUTES`).
Ambil dari host/VPS: `docker compose exec <svc> wget -qO- http://127.0.0.1:<port>/metrics` (port 4001-4011, gateway 8080), atau scraper di jaringan compose.
Bila memakai scraper luar jaringan privat, wajib set `METRICS_TOKEN`. Tidak ada port metrik yang dipublikasikan ke host.

**request_id:** log JSON memuat `reqId`, dan sejak hook `onRequest` juga `request_id` (baris awal "incoming request" hanya `reqId`, nilainya sama); id dari gateway/nginx (`X-Request-Id`) dipakai ulang dan diteruskan oleh `callService`
ke service hilir, sehingga satu permintaan bisa dilacak lintas service: `docker compose logs | grep <request_id>`.

**Runbook singkat:** error 5xx bertambah → cari `request_id` di tag event / log; lonjakan `rave_db_pool_waiting` → naikkan `DB_POOL_MAX` atau cari query lambat;
`rave_eventloop_lag_p99_seconds` > 0,2 dtk berkelanjutan → kerja CPU sinkron (cek job/handler baru). Pelapor berlebih? turunkan `SENTRY_MAX_PER_MIN` atau kosongkan `SENTRY_DSN` lalu restart.
Biaya memori terukur (tsx dev, 12 proses): lihat catatan PR #37.

## Observabilitas web, gateway & alur bisnis (#37 tahap 2)

Tambahan tahap 2 mengikuti pola tahap 1: **mati bawaan**, tanpa dependensi baru, tanpa perubahan compose/nginx/package.json.

### Saklar (Super Admin → Pengaturan → Observabilitas; real-time, tanpa deploy)

| Kunci | Bawaan | Efek |
|---|---|---|
| `observability.web_rum_enabled` | `false` | Browser mengamati LCP/INP/CLS/TTFB (PerformanceObserver) dan hasil mulai playback, lalu mengirim ke `POST /v1/platform/telemetry`. Mati = browser tidak membuat observer maupun request. |
| `observability.web_rum_sample_percent` | `10` | Keputusan sampling **sekali per muatan halaman** di browser (0 = tak ada yang dikirim). 10% cukup untuk p75 stabil bila trafik > ±1.000 muatan/hari; naikkan sementara saat investigasi. |
| `observability.web_errors_enabled` | `false` | Browser mengirim `window.onerror`, `unhandledrejection`, dan crash error boundary rute. Selalu dihitung di metrik; diteruskan ke vendor hanya bila `SENTRY_DSN` diset (syarat DPA tahap 1 berlaku sama). |

Pengguna dengan **Do-Not-Track / Global Privacy Control** tidak pernah mengirim apa pun, apa pun saklar server. Env tambahan:
`SENTRY_WEB_MAX_PER_MIN` (bawaan 10; batas kirim error web ke vendor, terpisah dari batas backend agar banjir error browser tidak menutup laporan backend).

### Data yang dikirim browser (dan yang tidak)

Dikirim: nama vital + nilai, hasil playback (`ok`/`fail`, alasan generik `network|timeout|server|stream|other`, latensi ms), error (jenis, pesan ter-redaksi
maks 300 karakter, stack tanpa origin/query, **pola rute** seperti `/artists/:id`, versi web). **Tidak dikirim:** URL/query/hash mentah, id lagu/pengguna, token, email, body request,
header, cookie (`credentials: 'omit'`, tanpa `Authorization`), localStorage. Server tidak menyimpan baris DB, IP, atau User-Agent dari endpoint ini; hanya agregat Prometheus.
Scrub dua lapis dengan aturan yang sama (`@rave/domain` `redact.ts`, dipakai `service-kit/scrub.ts` dan web): di browser sebelum keluar, lalu di server sebelum ke vendor.
Pagar klien: <= 10 batch/menit, <= 5 error/menit & 20/halaman, pesan identik sekali per halaman, kebisingan (ResizeObserver, Failed to fetch, ekstensi browser, chunk usang, ApiError 4xx) diabaikan.
Pagar server: body <= 16 KB, skema ketat (<= 10 event), label `route` hanya dari allowlist pola rute router (`WEB_ROUTE_PATTERNS` di `@rave/domain`, dijaga tes agar sinkron dengan router; selain itu `other`), URL/path berquery di pesan error dibuang di klien dan server, <= 300 deret per metrik. Balasan ingest: **204** (diterima, atau saklar mati: tidak diproses), **400** (skema tidak valid, hanya bila saklar hidup), **413** (> 16 KB). Event error ke vendor diberi tag `source: web-unverified` (berasal dari browser anonim, tak terverifikasi).

> **RUM bukan sumber alert kritis.** Data browser anonim, tersampel, dan bisa dipalsukan/diracuni siapa pun; alert paging (checkout, webhook pembayaran, playback server, upstream 503/504) berbasis metrik server. Metrik `rave_web_*` untuk tren dan investigasi, bukan dasar keputusan uang.
>
> **Privasi:** sebelum saklar RUM atau error web dinyalakan di produksi, tambahkan pemberitahuan di Kebijakan Privasi (dokumen belum ada; `/privasi` masih halaman naskah) yang menyebut telemetri performa/error anonim, tujuan, dan retensi. Jangan nyalakan sebelum itu. Gateway: kelas rate `telemetry` 60 req/mnt per IP (bucket sendiri, tidak memakan kuota API umum).

### Metrik baru (label `service`)

| Metrik | Sumber | Catatan |
|---|---|---|
| `rave_web_vitals_total{metric,rating,route}` | platform | rating good / needs-improvement / poor menurut ambang web.dev (LCP 2500/4000 ms, INP 200/500 ms, CLS 0,1/0,25, TTFB 800/1800 ms) |
| `rave_web_{lcp_ms,inp_ms,cls,ttfb_ms}` (histogram) | platform | tanpa label rute (hemat deret); p75 = `histogram_quantile(0.75, sum by (le) (rate(..._bucket[1h])))` |
| `rave_web_playback_start_total{outcome,reason}` + `rave_web_playback_start_ms` | platform | klik putar -> audio berjalan, dari browser (sampel). 4xx (402/403/404) bukan kegagalan platform dan tidak dihitung |
| `rave_web_errors_total{source}` | platform | `onerror`, `unhandledrejection`, `boundary` |
| `rave_gateway_upstream_5xx_total{upstream,route,status}` + `rave_gateway_upstream_5xx_duration_seconds` | gateway | semua 5xx di rute proxy (termasuk 503/504 karena upstream mati/macet). 503/504 juga ke pelapor error dengan `extra`: upstream, route (pola), status, errno, duration_ms; tag `request_id` |
| `rave_business_flow_total{flow,outcome}` | tiap service | `flow` = `ticket_checkout`, `premium_checkout`, `pro_checkout`, `invoice_checkout`, `payment_webhook`, `playback_start`; `outcome` = `ok` / `client_error` (4xx, mis. kuota habis) / `server_error` (5xx = kegagalan platform). Diturunkan dari pola rute di `service-kit/metrics.ts` (`BUSINESS_FLOWS`), tanpa menyentuh kode service |
| `rave_upload_direct_fallback_total{kind}` / `rave_upload_direct_complete_total{kind}` | catalog | Unggah Studio langsung ke bucket (#38): `fallback` = klien ditawari presigned tetapi memakai PUT lewat API (CORS bucket/CSP `connect-src`/presigned salah); `complete` = konfirmasi direct berhasil |
| `rave_media_requests_total{class,auth}` | catalog | Permintaan `/v1/catalog/media/*` (tiap Range dihitung): `class` = `free_rendition`/`premium`/`master`/`image`/`ad`, `auth` = `public`/`signed`/`unsigned`/`invalid`/`expired`. Mode `sign` (ADR-0009): `free_rendition` + `unsigned` harus mendekati nol ≥ 48 jam sebelum `enforce` |
| `rave_metrics_custom_dropped_total` | semua | deret kustom yang dibuang karena batas kardinalitas; > 0 = ada label liar, selidiki |

Biaya: tanpa `METRICS_ENABLED=1` semua pencatat adalah no-op (tidak ada alokasi). Dengan metrik aktif: <= 300 deret per metrik, beberapa KB RAM per service.

### Ambang alert (diterapkan di `infra/monitoring/rules/rave.yml`, lihat tahap 3 di bawah)

Disetel untuk trafik kecil VPS 2 GB: setiap alert rasio punya syarat volume minimum agar tidak berisik saat sepi. Semua ekspresi PromQL; `for` = lama berkelanjutan.

| Alert | Ekspresi | Ambang | Runbook |
|---|---|---|---|
| Upstream mati/macet | `sum by (upstream) (increase(rave_gateway_upstream_5xx_total{status=~"503\|504"}[5m]))` | > 0 selama 2 mnt = **page** | `docker compose ps`/`logs <upstream>`; cek RAM (`rave-deploy mem`, OOM kill); bila baru deploy -> rollback |
| 5xx gateway naik | `sum(rate(rave_gateway_upstream_5xx_total[5m])) / sum(rate(rave_http_requests_total{service="gateway"}[5m]))` | > 2% 5 mnt warn; > 10% 5 mnt page (min 100 req/5 mnt) | cari `request_id` dari event pelapor, lihat `upstream` & `route` untuk lokalisasi |
| Gagal checkout | `sum by (flow) (increase(rave_business_flow_total{flow=~".*_checkout",outcome="server_error"}[10m])) / sum by (flow) (increase(rave_business_flow_total{flow=~".*_checkout"}[10m]))` | > 2% 10 mnt warn; > 5% page (min 20 percobaan/10 mnt) | cek integrasi Midtrans (runbook Midtrans di bawah), log finance/ticketing per `request_id`, status PG Midtrans |
| Webhook pembayaran gagal | `increase(rave_business_flow_total{flow="payment_webhook",outcome="server_error"}[10m])` | >= 1 = warn; >= 5 page | dana masuk bisa tak tercatat; Midtrans mengulang notifikasi, tetapi cek signature/DB; setelah pulih pastikan invoice sinkron (`/invoices/:id/sync`) |
| Gagal mulai playback (server) | `increase(rave_business_flow_total{flow="playback_start",outcome="server_error"}[10m]) / increase(rave_business_flow_total{flow="playback_start"}[10m])` | > 1% 10 mnt warn; > 3% page (min 50) | cek playback/catalog/storage (URL media), disk, RAM |
| Gagal mulai playback (browser) | `sum(increase(rave_web_playback_start_total{outcome="fail"}[15m])) / sum(increase(rave_web_playback_start_total[15m]))` | > 3% 15 mnt warn (min 50 sampel) | bandingkan dengan alert server: bila hanya browser naik -> CDN/tunnel/HLS/codec |
| Latensi mulai putar | `histogram_quantile(0.95, sum by (le) (rate(rave_web_playback_start_ms_bucket[30m])))` | > 2 dtk warn; > 4 dtk page | cek `rave_http_request_duration_seconds` rute `/v1/playback/sessions`, lag event loop, DB pool |
| LCP buruk | `histogram_quantile(0.75, sum by (le) (rate(rave_web_lcp_ms_bucket[1h])))` | p75 > 2500 ms 1 jam warn (min 100 sampel) | regresi aset/cache (header `immutable`), ukuran bundle, TTFB |
| INP / CLS / TTFB buruk | sama dengan LCP untuk `rave_web_inp_ms` (200), `rave_web_cls` (0,1), `rave_web_ttfb_ms` (800) | p75 melewati ambang 1 jam | INP: tugas panjang di halaman terkait rute (`rave_web_vitals_total{rating="poor"}` per `route`); TTFB: gateway/nginx/tunnel |
| Unggah direct sering fallback | `sum(increase(rave_upload_direct_fallback_total[1h])) / (sum(increase(rave_upload_direct_fallback_total[1h])) + sum(increase(rave_upload_direct_complete_total[1h])))` | > 20% 1 jam warn (min 10 unggahan) | cek CORS bucket (PUT, origin web, header `content-type`), CSP `connect-src` gateway, kedaluwarsa presigned & jam server; unggahan tetap berhasil lewat API tetapi membebani VPS |
| Lonjakan error web | `sum(rate(rave_web_errors_total[15m]))` | > 3x rerata 24 jam dan > 0,05/dtk | rilis web baru? lihat event vendor (release = versi web) dan bandingkan `/v1/version`; rollback bila dimulai tepat setelah deploy |

Antrean job & kegagalan background (outbox/webhook retry) belum punya metrik: perlu kueri DB per service, tidak murah -> issue lanjutan.

## Prometheus + Alertmanager (#37 tahap 3)

Scraper dan alert untuk metrik `/metrics` (tahap 1-2). **Opt-in** (`profiles: [monitoring]`), tidak ikut `up` biasa, tanpa perubahan pada service RAVE, nginx, atau package.json.
Berkas: `infra/monitoring/{prometheus.yml,rules/rave.yml,tests/rave.test.yml,*-entrypoint.sh}`, service `prometheus` & `alertmanager` di `docker-compose.prod.yml`.

**Keputusan.** Prometheus + Alertmanager (image resmi, tag + digest tetap) dipilih daripada agen SaaS: metrik sudah berformat Prometheus, data tidak keluar server (UU PDP), tanpa biaya,
dan tambahan RAM kecil. Terukur (stack uji, 14 target, scrape 30 dtk): **Prometheus ±41 MiB, Alertmanager ±13,5 MiB** (batas `mem_limit` 256m / 64m, `GOMEMLIMIT` 200/48 MiB);
total ±55 MiB dari 2 GB. Retensi 7 hari dan maks 512 MB (`PROMETHEUS_RETENTION`, `PROMETHEUS_RETENTION_SIZE`); deret ±beberapa ribu = disk puluhan MB. Tanpa cAdvisor/node_exporter
(hemat RAM): RAM/disk host tetap dijaga `monitor:prod`; alert memori di sini memakai RSS proses Node vs `mem_limit` compose.

### Menyalakan (butuh izin pemilik; ini perubahan produksi)

1. Di `.env.production`: `METRICS_ENABLED=1` dan `METRICS_TOKEN=<acak panjang>` (`openssl rand -hex 32`). Deploy/restart service agar `/metrics` hidup (mereka membaca env saat start).
2. Kanal alert = `/etc/rave/monitor.env` yang sama dengan `monitor:prod` (nama env identik: `ALERT_EMAIL_TO/FROM`, `ALERT_SMTP_URL` atau `ALERT_SMTP_HOST/PORT/USER/PASS`, `RESEND_API_KEY`, `ALERT_WEBHOOK_URL`, `ALERT_TELEGRAM_CHAT_ID`).
   Alertmanager hanya membaca berkas itu (bukan `.env.production`); entrypoint menyusun konfigurasi: SMTP/Resend (via `smtp.resend.com`), Telegram/Discord/Slack memakai integrasi bawaan, URL lain = webhook JSON Alertmanager. Pesan "resolved" ikut terkirim.
3. `PROFILES="monitoring" scripts/prod.sh up` (atau `docker compose ... --profile monitoring up -d prometheus alertmanager`). Service RAVE tidak ikut di-restart.
4. Verifikasi: `docker compose ps` (healthy), UI Prometheus (di bawah) → Status → Targets: 12 target `rave` + 2 internal `UP`; log `alertmanager` menyebut `kanal aktif -> email=1 webhook=...`.

Target `rave` yang `DOWN` dengan 404/401 = `METRICS_ENABLED`/`METRICS_TOKEN` belum cocok di service itu (token dikirim sebagai header `X-Metrics-Token`; tidak ada port metrik di host).
Rollback: `docker compose --profile monitoring stop prometheus alertmanager` (lalu `rm -f`); service RAVE tidak terpengaruh. Volume `prometheus_data`/`alertmanager_data` dibiarkan (hapus hanya dengan izin).

### Akses UI (tanpa port publik)

Hanya loopback host: Prometheus `127.0.0.1:19090`, Alertmanager `127.0.0.1:19093` (`PROMETHEUS_PORT`, `ALERTMANAGER_PORT`; bukan 80/443/8081). Dari mesin dev:
`ssh -L 9090:127.0.0.1:19090 -L 9093:127.0.0.1:19093 $RAVE_VPS_SSH` lalu buka `http://127.0.0.1:9090` / `:9093`. UI tidak punya autentikasi: jangan dipublikasikan lewat tunnel Cloudflare/nginx.
Admin API dan lifecycle API Prometheus tidak diaktifkan. Reload aturan: `docker compose --profile monitoring restart prometheus`.

### Alert & runbook

`severity=page` = segera, diulang tiap 4 jam; `warn` = tinjau jam kerja, diulang tiap 12 jam. Dikelompokkan per severity (satu pesan memuat beberapa alert), tunda 30 dtk, subjek email `[RAVE ALERT]` / `[RAVE PULIH]`.
Semua ratio punya syarat volume minimum. Alert yang metriknya belum ada (mis. `rave_business_flow_total` dari tahap 2 sebelum dirilis) tidak aktif, bukan error.

| Alert (`for`) | Kondisi | Tindakan (runbook) |
|---|---|---|
| `RaveTargetDown` (3 mnt, page) | `up{job="rave"} == 0` <a id="alert-target-down"></a> | `docker compose ps/logs <svc>`; 404/401 = env metrik; baru deploy = rollback. `RaveGatewayUpstreamDown` (503/504 dari gateway) sama |
| `RaveServiceCrashLoop` (page) | >= 3 restart/30 mnt <a id="alert-crash-loop"></a> | `docker inspect` OOMKilled, `rave-deploy mem`, log sebelum mati; rollback bila baru deploy |
| `RaveMemoryNearLimit` (10 mnt, warn) | RSS > 400 MB (> 800 MB: catalog/booking/live) <a id="alert-memori"></a> | cek kebocoran/beban; ffmpeg/Chromium dihitung terpisah; naikkan limit hanya setelah menilai RAM host (`free -m`) |
| `RaveEventLoopLag`, `RaveDbPoolWaiting`, `RaveLatencyP95High`, `RaveTicketOrderP95High`, `RaveWebPlaybackStartSlow` <a id="alert-latensi"></a> | lag p99 > 0,2 dtk; pool antre; p95 service > 1 dtk; **order tiket p95 > 500 ms (target #36)**; p95 mulai putar browser > 2 dtk | CPU sinkron / query lambat / `DB_POOL_MAX`; ruang tunggu #36; rute `/v1/playback/sessions` |
| `RaveHttp5xxWarn/Page`, `RaveGatewayUpstream5xxWarn/Page` (5 mnt) <a id="alert-5xx"></a> | 5xx > 2% (warn) / > 10% (page), min 100 req | cari `request_id` pada event pelapor/log; lihat `upstream` & `route`; rollback bila tepat setelah deploy |
| `RaveCheckoutFailWarn/Page` (10 mnt), `RavePaymentWebhookFailWarn/Page` <a id="alert-checkout"></a> | checkout server_error > 2% / 5% (min 20); webhook gagal >= 1 / >= 5 per 10 mnt | runbook Midtrans di bawah; dana bisa belum tercatat -> sinkron invoice `/invoices/:id/sync` setelah pulih |
| `RavePlaybackStartFailWarn/Page`, `RaveWebPlaybackStartFailBrowser` <a id="alert-playback"></a> | playback server_error > 1% / 3% (min 50); browser fail > 3% (warn saja) | catalog/storage/disk/RAM; hanya browser naik = CDN/tunnel/HLS |
| `RaveObjectStoreDenied` (warn) <a id="alert-objectstore"></a> | `rave_objectstore_denied_total` naik > 5/15 mnt | kredensial S3 salah/kedaluwarsa, izin dicabut, bucket salah (#38) |
| `RaveS3QuotaNearFull` (10 mnt, warn) | `rave_s3_used_pct >= rave_s3_warn_pct` (hanya bila `storage.s3_quota_gb` > 0) | bucket hampir penuh menurut kuota paket vendor: naikkan paket / bersihkan; angka dihitung job `s3-usage` (platform), lihat Infrastruktur → Storage. Status `rave_s3_usage_status` 1 = izin ListBucket belum diberikan, 2 = galat hitung |
| `RaveWebVitalsPoor`, `RaveWebErrorSpike` (warn) <a id="alert-web-vitals"></a> | LCP/INP/TTFB p75 buruk 1 jam; error browser > 3x rerata | regresi aset/bundle; bandingkan `/v1/version`. RUM tersampel & bisa diracuni: tidak pernah page |
| `RaveAlertNotificationsFailing`, `RaveMonitoringDown` (warn) <a id="alert-kanal"></a> | Alertmanager gagal kirim; Prometheus/Alertmanager mati | kredensial kanal (uji dengan langkah di bawah), `docker compose logs alertmanager`; `monitor:prod` & uptime GitHub tetap berjalan terpisah |

Batas yang disengaja: tidak ada alert RAM/disk **host**, container restart tingkat Docker, dan backup di sini; itu tugas `monitor:prod` (§1). Jika VPS atau seluruh stack mati, Prometheus ikut mati: sinyal itu datang dari `monitor:prod` + uptime eksternal (§2.6).

### Uji

- Statis (tanpa menjalankan stack; image resmi lewat Docker): dari `infra/monitoring`
  `docker run --rm -v "$PWD:/w:ro" -w /w --entrypoint promtool prom/prometheus:v3.17.0 check config prometheus.yml`, `... check rules rules/rave.yml`, `... test rules tests/rave.test.yml`
  (9 skenario: target down, crash loop, 5xx, checkout, p95 order tiket, webhook, objectstore, memori).
  Konfigurasi Alertmanager disusun saat start; periksa dengan `docker compose exec alertmanager amtool check-config /tmp/alertmanager.yml`.
- Alert uji ke kanal asli (tanpa mengubah aturan): `docker compose exec alertmanager amtool alert add RaveUji severity=warn --annotation=summary="uji kanal" --annotation=runbook="OPERATIONS.md#alert-kanal" --alertmanager.url=http://127.0.0.1:9093`
  — pesan tiba setelah ±30 dtk; hapus dengan `amtool silence add alertname=RaveUji` (opsi `--alertmanager.url` sama).
- Integrasi uji lokal: scrape `gateway` dengan token sungguhan (header `X-Metrics-Token`), `RaveTargetDown` sungguhan menembak ke penerima webhook (2026-12-19). Email SMTP/Telegram belum diuji dengan kredensial asli (butuh `monitor.env` terisi).

### Keamanan

Token metrik hanya di `.env.production` (env Prometheus), ditulis entrypoint ke tmpfs 0600 dan dibaca lewat `http_headers.files`; tidak ada di repo, image, argv. Kredensial kanal hanya di `monitor.env` -> env container Alertmanager -> berkas tmpfs 0600 (opsi `*_file`); tidak muncul di YAML/log.
Container: root filesystem read-only, `cap_drop: ALL`, `no-new-privileges`, user `nobody`, port loopback. Jaringan: Alertmanager hanya di network `monitoring` (tidak bisa menjangkau service RAVE/Postgres); Prometheus di `default` (scrape) + `monitoring`. Pesan alert hanya memuat nama alert, label (`service`, `flow`, `upstream`), angka agregat; tanpa data pengguna.

**Rahasia di environ: batas yang jujur.** Entrypoint menulis rahasia ke tmpfs lalu `unset` sebelum `exec`, sehingga proses Prometheus/Alertmanager tidak mewarisinya (`/proc/1/environ` kosong dari rahasia, diuji).
Namun `docker inspect <container>` tetap menampilkan nilai env yang diberikan compose; siapa pun yang bisa menjalankan docker di host (root/grup docker) dapat membacanya, sama seperti semua service RAVE lain.
**Rotasi `METRICS_TOKEN`** (tiap 90 hari atau bila bocor): buat token baru (`openssl rand -hex 32`), ganti di `.env.production`, deploy ulang service RAVE (membaca env saat start) lalu `docker compose --profile monitoring up -d --force-recreate prometheus`;
selama jeda target tampil DOWN 401/404 (alert `RaveTargetDown` menunggu 3 mnt). Kredensial kanal: ganti di `monitor.env`, `up -d --force-recreate alertmanager`.

## Log terpusat (#37 tahap 4, ADR-0007)

Agregasi log JSON seluruh service Node di satu tempat, dengan penyamaran PII, retensi terbatas, dan alert berbasis log. **Opt-in** (`profiles: [logging]`), mati secara bawaan,
tanpa perubahan pada service/nginx. Berkas: `infra/logging/{vector.yaml,parse.vrl,scrub.vrl,entrypoint.sh,healthcheck.sh,logq.sh,tests/}`, service `vector` di `docker-compose.prod.yml`,
aturan `rave-logs` di `infra/monitoring/rules/rave.yml`, job `rave-logs` di `infra/monitoring/prometheus.yml`. Keputusan stack & alasan: `docs/adr/0007-log-terpusat.md`.

**Mengapa profil sendiri.** `logging` berdiri sendiri (berkas NDJSON tanpa Prometheus) dan `monitoring` tetap utuh; alert log butuh keduanya: `PROFILES="monitoring logging" scripts/prod.sh up`.

**Terukur** (Docker Desktop, 12 service nyata, scrape 30 dtk): **Vector 42-63 MiB RSS** (batas `mem_limit` 128m, 0,25 CPU, ≤ 10 % CPU saat backfill, ±1 % normal); Prometheus ±57 MiB, Alertmanager ±15 MiB.
Total `monitoring` + `logging` ±135 MiB dari 2 GB. Disk: ±20 MB/hari mentah (terutama baris healthcheck), 7 hari ≈ 140 MB, batas keras 512 MB.

### Menyalakan (butuh izin pemilik; ini perubahan produksi)

1. Prasyarat: `monitoring` sudah aktif bila ingin alert (bagian Prometheus di atas). Tidak ada env wajib baru.
2. `PROFILES="monitoring logging" scripts/prod.sh up` (atau `docker compose ... --profile logging up -d vector`). Service RAVE tidak di-restart; Prometheus perlu dimuat ulang agar
   membaca job & aturan baru: `docker compose --profile monitoring up -d --force-recreate prometheus`.
3. Verifikasi: `docker compose ps vector` = healthy; log `vector`: `logging aktif: proyek=rave service=[...]`; Prometheus → Status → Targets: job `rave-logs` `UP`; dalam 1-2 menit
   `docker compose exec vector sh /logq.sh -n 3` menampilkan event; `docker compose exec vector ls /tmp/rave-logs` memuat satu symlink per service RAVE (bukan container lain).
4. Rollback: `docker compose --profile logging stop vector` lalu `rm -f vector` (log asli Docker tidak berubah; volume `vector_logs`/`vector_data` dibiarkan, hapus hanya dengan izin).

Env (semua opsional, di `.env.production`): `LOG_RETENTION_DAYS` (7), `LOG_MAX_MB` (512), `LOG_SERVICES` (12 service Node), `LOG_SCRUB_SALT` (kosong = acak per start; isi bila hash email perlu stabil antar restart — jangan dibagikan),
`VECTOR_MEM` (128m), `VECTOR_CPUS` (0.25). Tanpa port host: metrik di `vector:9598` hanya di jaringan `monitoring`.

### Query contoh

Di server (tidak ada UI; keluaran NDJSON, satu event per baris: `timestamp`, `service`, `level`, `msg`, `request_id`, `req`/`res`, bidang lain apa adanya):

```
docker compose exec vector sh /logq.sh -s finance -l error            # error finance, 1 hari terakhir (maks 200 baris; -n, -d untuk ubah)
docker compose exec vector sh /logq.sh 55e2d61c-5221-4e01-8ab6-db9ff17d75ae   # satu request_id lintas service (-d 2 untuk 2 hari)
docker compose exec vector sh /logq.sh -s gateway -d 3 '"statusCode":502'      # pola literal (grep -F)
docker compose exec vector sh /logq.sh -s ticketing -l warn | jq -r '[.timestamp,.msg]|@tsv'   # jq di mesin sendiri
docker compose exec vector sh /etc/vector/entrypoint.sh sweep         # terapkan retensi sekarang
```
Metrik (Prometheus UI, `127.0.0.1:19090`): `sum by (service,level) (increase(rave_log_lines_total[1h]))`, `increase(rave_log_unparsed_total[1h])` (baris non-JSON/stderr),
`increase(rave_log_redactions_total[1h])` (baris yang disamarkan: lonjakan = ada kode yang mulai mencatat data sensitif; cari sumbernya, jangan matikan penyamaran).

### Alert & runbook

| Alert (`for`) | Kondisi | Tindakan <a id="alert-log"></a> |
|---|---|---|
| `RaveLogErrorBurst` (5 mnt, warn) | >= 20 baris `error`/`fatal` per 5 mnt untuk satu service | `logq.sh -s <svc> -l error`; ambil `request_id` lalu telusuri lintas service; cocokkan dengan deploy terakhir (rollback bila tepat setelahnya) |
| `RaveLogFatal` (warn) | >= 1 baris `fatal` dalam 10 mnt | proses mencatat fatal sebelum keluar: lihat log terakhir sebelum mati + alert crash-loop / `docker inspect` OOMKilled |
| `RaveLogUnparsedSpike` (10 mnt, warn) | > 50 baris non-JSON per 15 mnt | stack dump/stderr/pustaka berisik di luar pino (ffmpeg, Chromium, `console.error`); `logq.sh -s <svc> -l error` |
| `RaveLogShipperDown` (5 mnt, warn) | target `rave-logs` tidak bisa di-scrape | `docker compose ps/logs vector`; log asli Docker tetap utuh, hanya agregasi yang berhenti |
| `RaveLogShipperStalled` (10 mnt, warn) | service hidup tetapi 0 baris log baru dalam 15 mnt | `docker compose logs vector` (izin `/var/lib/docker/containers`, symlink di `/tmp/rave-logs`); healthcheck container memeriksa denyut discovery |

Alert log sengaja `warn` saja dan tidak menggandakan alert 5xx/crash-loop; kanal sama (Alertmanager, `monitor.env`).

### Retensi, keamanan & PII

- **Retensi**: NDJSON harian per UTC; gzip setelah 2 hari; hapus > `LOG_RETENTION_DAYS` hari atau bila total > `LOG_MAX_MB` (hari terlama dulu, hari ini tidak pernah). Sapuan tiap jam. Mode berkas 0600, volume `vector_logs` hanya dapat dibaca root host/`docker exec`.
- **Penyamaran** sebelum disk (`scrub.vrl`; tes `vector test`): kunci sensitif (password/otp/token/secret/authorization/cookie/phone/nik/…) → `[redacted]` di kedalaman berapa pun; email → `email:<hash>` bergaram; JWT, Bearer, kunci vendor,
  telepon, NIK, angka ≥ 10 digit, kredensial dalam URL → penanda; `req.url`: query sensitif disembunyikan & segmen path token → `:tok`; IPv4 → `a.b.c.0`. Aturan dicerminkan dari `packages/domain/src/redact.ts`:
  ubah keduanya bersama. Header/cookie/body tidak dicatat oleh logger bawaan; serializer `req` service-kit/gateway (`logSerializers`) juga membersihkan URL di sumber.
- **Cakupan**: hanya container proyek `rave` & service di `LOG_SERVICES` (symlink dibuat `entrypoint.sh`; label proyek dibaca dari `config.v2.json`). Log container lain di host (Danantrex) tidak dibuka. Tanpa `docker.sock`, tanpa egress, tanpa port host.
- **UU PDP**: log operasional terpseudonim, retensi 7 hari, di server sendiri, tanpa transfer lintas batas; catat di RoPA. Permintaan hapus data tidak perlu menelusuri log (data sudah disamarkan; sisanya kedaluwarsa otomatis).
- Batas: web (nginx), Postgres, Redpanda tidak ikut (non-JSON, memuat IP klien/URL mentah); lihat `docker compose logs <svc>`. Event > 15 menit saat dibaca (mulai pertama) tidak dihitung di metrik.

### Uji

`scripts/logging-check.sh` (butuh Docker; image resmi): `vector validate`, `vector test` (7 skenario parse + scrub), `promtool check config/rules` + `test rules` (termasuk 3 skenario alert log).
Stack uji lokal tanpa mengganggu proyek lain: `docker compose -p rave37 -f docker-compose.prod.yml --profile logging --profile monitoring up -d vector prometheus alertmanager` (container berlabel proyek `rave37`
dan `LOG_COMPOSE_PROJECT` ditimpa lewat file override; 2026-12-21: target `rave-logs` UP via DNS-SD, `RaveLogErrorBurst`/`RaveLogUnparsedSpike` firing dan sampai ke Alertmanager, container berlabel proyek lain tidak terbaca).

## Runbook: diagnosa Midtrans & refund gagal 401/403

- Dasbor Platform → Integrasi → Pembayaran → **Uji koneksi** memeriksa Core API dan Snap terpisah (Snap: POST body kosong,
  400 = akses OK, 401 = kunci salah, 403 = Snap ditolak untuk akun — cek Snap Preferences/akses akun di dasbor Midtrans).
  Log finance `checkout payment gateway gagal` memuat `httpStatus` dan pesan Midtrans; pembeli hanya melihat pesan umum.
- Refund yang gagal karena 401/403 dari Midtrans berstatus **FAILED tanpa retry otomatis** (galat permanen). Setelah izin/kunci
  Midtrans diperbaiki, admin (izin `finance.refund`) memakai `POST /v1/admin/finance/refunds/:referenceId/retry`
  (`refund_key` sama, aman diulang; tercatat audit `refund.retry`), atau menyelesaikannya lewat jalur transfer manual.

## Runbook: aktivasi WhatsApp (Meta Cloud API)

Diatur di dasbor **Super Admin → Platform → Integrasi → WhatsApp** (menang atas env `WHATSAPP_PROVIDER`/`WA_*`; berlaku ≤ ±15 detik, tanpa restart). Rahasia terenkripsi memakai `INTEGRATIONS_KEY`/`KYC_KEY` — mengganti kunci itu membuat token tersimpan tak terbaca (dasbor memintanya diisi ulang).

1. **Akun Meta Business** terverifikasi (business.facebook.com → Security Center → Business verification) — perlu agar batas kirim naik di atas 250 penerima/24 jam.
2. **Meta for Developers** → buat App tipe *Business* → tambahkan produk **WhatsApp**. Catat **App secret** (Settings → Basic).
3. **WhatsApp Manager** → buat/pakai WABA, tambahkan **nomor** pengirim khusus (tidak boleh sedang dipakai di aplikasi WhatsApp biasa), verifikasi OTP, isi nama tampilan (disetujui Meta). Catat **Phone Number ID** dan **WABA ID** (API Setup).
4. **System User** (Business Settings → Users → System users) → beri aset WABA dengan izin `whatsapp_business_messaging` + `whatsapp_business_management` → *Generate token* **permanen** (jangan token uji 24 jam). Itu **Access token**.
5. **Templat** (WhatsApp Manager → Message templates):
   - `rave_otp`, kategori **Authentication**, tombol *Copy code*, bahasa **Indonesia (id)**; buat juga bahasa **English (en)** dengan nama yang sama bila ingin pengguna berbahasa Inggris (isi `WA_TEMPLATE_LANG_EN=en`).
   - (Opsional) `rave_notifikasi`, kategori **Utility**, bahasa `id`, isi mis. `*{{1}}* — {{2}} {{3}}` (3 variabel teks: judul, isi, tautan). Tanpa templat ini notifikasi WhatsApp dikirim sebagai pesan bebas yang **hanya sampai bila pengguna menghubungi nomor bisnis dalam 24 jam terakhir**; untuk produksi, siapkan templat ini.
   - Tunggu status **APPROVED** (biasanya menit–24 jam).
6. Dasbor: provider **Meta WhatsApp Cloud API**, isi Phone Number ID, WABA ID, Access token, nama templat, bahasa, App secret, dan **Verify token** (tombol *Buat token acak*), alasan perubahan → **Simpan**.
7. **Webhook**: Meta → App → WhatsApp → Configuration → *Callback URL* = `<PUBLIC_WEB_URL>/v1/webhooks/whatsapp` (ditampilkan & bisa disalin di kartu), *Verify token* sama dengan di dasbor → Verify and save → langganan field **messages**. Handshake gagal (403) = provider bukan `meta`, token beda, atau cache konfigurasi belum ±15 dtk.
8. **Uji**: *Uji koneksi* (nomor pengirim + status templat; hasil ID/EN) lalu *Kirim pesan uji* ke nomor sendiri (templat OTP, kode `000000`). Kartu menampilkan status pengiriman 24 jam (terkirim/diterima/dibaca/gagal) bila webhook aktif.
9. Setelah OTP WhatsApp terbukti terkirim, `kyc.require_phone` boleh dinyalakan (docs/GO-LIVE.md).

Diagnosa: 401 = token salah/kedaluwarsa; 403 = izin/aset System User kurang; 404 = Phone Number ID/WABA salah; `failed` 131026 = nomor penerima tidak punya WhatsApp; 130429/131056 = batas laju (dicoba ulang untuk notifikasi, tidak untuk OTP). Log hanya memuat nomor termasking, kode galat Graph, dan tidak pernah isi pesan/OTP/token. Rate limit gateway webhook (kelas `wa`) 600/menit/IP. Migrasi: platform `006_whatsapp_integration`, notification `006_wa_message_status` (otomatis saat service start; ringan, indeks parsial kecil).


## Peta dasbor Super Admin — tile OpenStreetMap (#120 B3)
- Tab **Demografi** di `/admin` memuat peta Leaflet dengan tile `https://tile.openstreetmap.org/{z}/{x}/{y}.png` (diambil browser admin langsung). **CSP tidak perlu diubah**: `img-src` produksi sudah mengizinkan `https:` (lihat `infra/docker/nginx/default.conf.template`); tidak ada `connect-src`/`script-src` baru (Leaflet & leaflet.heat dibundel, tidak dari CDN). Bila `img-src` suatu hari diperketat, tambahkan hanya `https://tile.openstreetmap.org`.
- Kebijakan pemakaian tile OSM (https://operations.osmfoundation.org/policies/tiles/): atribusi "© OpenStreetMap contributors" wajib terlihat (sudah di peta), jangan mengosongkan header `Referer` (kebijakan `strict-origin-when-cross-origin` sudah memenuhi), tanpa prefetch/bulk, cache browser dihormati. Pemakaian admin internal ringan sesuai; **bila trafik naik atau peta dibuka publik, ganti ke penyedia tile berbayar/self-host** (ubah `OSM_TILES` & atribusi di `apps/web/src/lib/insights.ts`).
- Privasi: saat membuka peta, browser Super Admin terhubung langsung ke server tile OSM (pihak ketiga) — yang terkirim hanya IP admin, origin RAVE (Referer dipangkas ke origin), dan koordinat tile area Indonesia; tidak ada data pengguna RAVE. Sebutkan di Kebijakan Privasi/catatan pemrosesan internal.
- Bila tile tidak terjangkau, peta tetap menampilkan titik panas dan UI memberi catatan; tabel kota/provinsi tetap lengkap. Heatmap = pusat kota (agregat ≥ k=10), bukan geolokasi pengguna (tidak ada GPS/IP yang dikumpulkan).
