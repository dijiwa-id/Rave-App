# ADR-0007: Log terpusat — Vector (tanpa Loki/Grafana) → NDJSON berotasi + metrik log ke Prometheus

- Status: Diterima — 2026-12-21 (#37 butir "log JSON teragregasi"). Opt-in (profil compose `logging`), mati secara bawaan.
- Konteks: semua service Node (pino/Fastify) sudah menulis **JSON satu baris ke stdout** dengan `svc`, `instance`, `reqId`/`request_id`
  (#103); Docker menyimpannya per container (`json-file`, 20 MB × 5). Kekurangannya: log tersebar di 12+ container (melacak satu
  `request_id` lintas service = `docker compose logs | grep`), tidak ada retensi yang terukur, dan tidak ada alert dari isi log
  (error yang tidak berujung 5xx: job latar, bus event, pengirim email/WA, stderr). Lingkungan: VPS **2 GB RAM bersama Danantrex**
  (RAM batas utama; tidak boleh ada kejutan bagi server bersama), `monitoring` (Prometheus ±57 MiB + Alertmanager ±15 MiB) sudah ada,
  data pengguna tunduk UU PDP (log boleh memuat pengenal pribadi hanya secukupnya, dengan retensi terbatas).

## Opsi

| | A. Loki + Promtail/Alloy (+ Grafana) | B. Vector → NDJSON + metrik (dipilih) | C. Hanya driver Docker `local` + rotasi |
|---|---|---|---|
| RAM (terukur/perkiraan) | Loki **46 MiB idle → 81 MiB** setelah ±10 ribu baris (terukur, `grafana/loki:3.5.0`, konfigurasi bawaan). Di produksi tumbuh dengan indeks/chunk; Promtail sudah **deprecated** (pengganti: Grafana Alloy, ±100+ MiB — perkiraan, tidak diukur); Grafana untuk UI ±150-250 MiB (perkiraan). Total ±300-450 MiB | **Vector 42-63 MiB** (terukur, 12 container nyata, 2 thread); tanpa Grafana | 0 tambahan |
| Disk/retensi | Chunk + indeks; retensi lewat compactor | NDJSON harian, gzip setelah 2 hari (±10×), hapus > `LOG_RETENTION_DAYS` (7) atau total > `LOG_MAX_MB` (512) | `max-size × max-file` per container; tanpa retensi menurut waktu |
| Kueri | LogQL (Grafana/logcli) | `grep`/`jq` atas NDJSON (`logq.sh`); tanpa UI | `docker compose logs` |
| Alert dari log | Ruler Loki → Alertmanager | Metrik `rave_log_*` → Prometheus → Alertmanager **yang sudah ada** | tidak ada |
| Komponen baru | 2-3 container, 1 dasbor berlogin (kredensial + akses) | 1 container, tanpa UI/kredensial/port | 0 |
| PII/PDP | scrub di shipper tetap perlu; indeks label bisa menyimpan nilai | scrub di pipeline sebelum menyentuh disk | log mentah (tanpa scrub) |

## Keputusan

**Vector** (satu container, image resmi `timberio/vector` tag + digest tetap) sebagai pengumpul + penyamar + penulis, **tanpa** Loki/Grafana:

1. **Sumber**: berkas `json-file` Docker, dibaca lewat bind `:ro` `/var/lib/docker/containers` — **bukan `docker.sock`** (akses penuh ke daemon =
   root di host bersama). Karena direktori itu memuat log SEMUA container host (termasuk Danantrex), `entrypoint.sh` hanya membuat symlink untuk container
   berlabel `com.docker.compose.project=rave` dan service yang terdaftar di `LOG_SERVICES`; Vector hanya mengikuti symlink tersebut. Container lain tidak pernah dibuka
   (hanya label `config.v2.json` yang diperiksa). Teruji: container berlabel proyek lain tidak muncul di keluaran. Nama service diambil dari label compose, bukan dari isi log.
2. **Pengurai & penyamar** (`parse.vrl`, `scrub.vrl`, diuji `vector test`): pino numerik → `level` nama; `reqId` → `request_id`; baris non-JSON (stderr, stack dump)
   dipertahankan (`level=error` bila stderr). Penyamaran cermin `@rave/domain redact` (kunci sensitif di kedalaman berapa pun → `[redacted]`; email → `email:<hash10>`
   bergaram, JWT/Bearer/kunci vendor/telepon/NIK/angka panjang/kredensial URL → penanda; query sensitif & segmen path berbentuk token di `req.url`; IPv4 → oktet terakhir 0).
   Di sumber, `service-kit` kini memakai serializer `req` yang membersihkan URL (`logSerializers`) — pertahanan berlapis, bukan pengganti.
3. **Keluaran**: (a) NDJSON `/var/log/rave/YYYY-MM-DD/<service>.ndjson` (volume `vector_logs`, mode 0600, tanpa port); (b) metrik `rave_log_lines_total{service,level}`,
   `rave_log_unparsed_total`, `rave_log_redactions_total` + metrik internal Vector di `vector:9598` (jaringan `monitoring`, tanpa port host) yang di-scrape Prometheus lewat DNS-SD
   (tanpa container `vector` tidak ada target → tidak ada alert palsu). **Tidak ada sink jaringan keluar** — log tidak meninggalkan server.
4. **Alert** (aturan `rave-logs` di `infra/monitoring/rules/rave.yml`, tes `promtool`): lonjakan error/fatal per service, fatal, baris non-JSON berlebih, pengirim mati/macet.
   Semua `warn`: sinyal "page" tetap dari 5xx/crash-loop/target-down (tidak digandakan).
5. **Profil terpisah `logging`** (bukan digabung ke `monitoring`): bisa dinyalakan tanpa Prometheus (berkas saja) dan sebaliknya; alert log butuh keduanya
   (`PROFILES="monitoring logging"`). Batas: `mem_limit` 128m, `cpus` 0.25, `pids_limit` 128, root FS read-only, `cap_drop: ALL`, `no-new-privileges`.
   Berjalan sebagai root **hanya** karena berkas log milik root 0640 (tanpa capability apa pun).

### Retensi & UU PDP
Log dianggap data pribadi terpseudonim (request_id, id pengguna, IP termasking). Retensi bawaan **7 hari** (maks 30 yang disarankan), tersapu otomatis (jam), plus batas ukuran;
penyamaran dilakukan sebelum disk, sehingga permintaan hapus data tidak membutuhkan penelusuran log. Log asli Docker (20 MB × 5 per container) tidak diubah — itu retensi yang sudah ada
dan lebih pendek dalam waktu. Catat di RoPA: "log operasional, 7 hari, di server sendiri, tanpa transfer".

### Konsekuensi & batas yang disengaja
- Tidak ada UI/kueri ad-hoc yang nyaman; untuk kebutuhan itu jalur naiknya sudah jelas: ganti sink `files` dengan sink `loki` (±5 baris di `vector.yaml`) dan tambahkan Loki + Grafana
  bila RAM VPS naik / pindah server — pipeline parse/scrub dipakai ulang tanpa perubahan.
- Hanya service Node (12) yang diambil; log web (nginx), Postgres, Redpanda tidak (non-JSON, memuat IP klien/URL mentah). Mereka tetap di log Docker bawaan.
- Baris "incoming request/completed" dari healthcheck Docker (±2 baris/30 dtk/service) ikut tersimpan: terukur ±1,2 KB/menit/service, ±20 MB/hari untuk 12 service tanpa trafik pengguna
  (7 hari ≈ 140 MB sebelum gzip, di bawah batas 512 MB; gzip pada log berulang biasanya ≈ 10×, tidak diukur). Menekannya di sumber (`disableRequestLogging` untuk `/healthz`) adalah perbaikan terpisah.
- Garis waktu event memakai `time` pino; event lebih tua dari 15 menit saat dibaca (mulai pertama/backfill) tidak dihitung di metrik agar tidak memicu alert.
- Rotasi `json-file` Docker: Vector tetap membaca berkas yang sudah diganti nama sampai habis; jeda > 20 MB × 5 antara dua kali baca (Vector mati lama) berarti log itu hilang dari agregasi (tetap ada di Docker selama belum terotasi).
