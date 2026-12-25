# ADR-0006: Object storage S3-compatible untuk upload & media — presigned URL, bucket privat, migrasi bertahap

- Status: Diterima (tahap 1) — 2026-12-19 (#38). Vendor/region **belum dipilih** (keputusan pemilik; lihat "Opsi vendor").
- Konteks: upload master/sampul dan rendisi audio hidup di volume `storage` VPS (2 GB RAM, disk kecil). Akibatnya: (1) Cloudflare Free
  membatasi body 100 MB sehingga master lossless besar tidak bisa lewat tunnel (gateway menerima 2 GB hanya jika klien memintas
  Cloudflare); (2) setiap unggahan/pemutaran melewati proses catalog (RAM, bandwidth VPS); (3) disk VPS menjadi batas katalog dan
  satu-satunya salinan berkas (backup off-site #29 hanya menyalin volume). Perlu penyimpanan terpisah yang bisa tumbuh tanpa mengubah
  kontrol akses media yang sudah ada (pratinjau 30 dtk #8, token/URL bertanda tangan #14).

## Keputusan

### Antarmuka & driver
- Satu adapter `ObjectStore` (`packages/service-kit/src/object-storage.ts`), **SigV4 ditulis sendiri dengan `node:crypto`** + `node:http(s)`:
  tanpa `@aws-sdk` (puluhan MB `node_modules`, ratusan MB heap saat dimuat — tidak muat di batas 1 GB catalog). Operasi yang dipakai
  hanya PUT/GET(Range)/HEAD/DELETE + presigned PUT. Diuji dengan vektor resmi AWS (GET+Range, presigned GET, PUT) di `object-storage.test.ts`.
- `STORAGE_DRIVER=local` (bawaan): **tidak ada perubahan perilaku** — `createObjectStore()` mengembalikan `null` dan semua kode
  jatuh ke jalur disk yang sama seperti sebelumnya. `s3`: butuh `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
  (+ `S3_REGION`, `S3_PUBLIC_ENDPOINT`, `S3_PATH_STYLE`, `S3_PRESIGN_TTL_S`). Salah konfigurasi → service gagal start (gagal-tertutup);
  produksi wajib `https://`.

### Konfigurasi via dasbor (2026-12-21)
Kind integrasi `storage` (Platform → Integrasi; provider `local` | `s3`) menggantikan env bila diatur; field = nama env `S3_*`. catalog & finance membaca SEKALI saat start (dasbor > env; platform tak terjangkau → env + peringatan) — **tidak ada hot-swap driver** karena berisiko memecah data (berkas terbelah antara disk dan bucket); perubahan berlaku setelah restart, dan pergantian driver menampilkan daftar langkah migrasi (`storage:migrate` / `storage:hydrate`) tanpa menjalankannya otomatis. Platform tak terjangkau saat start dibedakan per lingkungan: dev → fallback env + peringatan; produksi → retry ±60 dtk (backoff) lalu gagal start (restart policy mengulang) karena driver tebakan dapat memecah data, dengan pengecualian darurat `STORAGE_ALLOW_ENV_FALLBACK=1` (peringatan keras, `fallback_reason` tetap terisi). Uji koneksi = probe PUT/HEAD/GET/DELETE di `_rave-probe/` + cek presign. Vendor tetap tidak dikunci: pemilik berencana memakai Dahono (region Jakarta, `auto` diterima) — data di Jakarta tetap di Indonesia sehingga tidak memicu transfer lintas negara UU PDP Pasal 56; path-style dan kecocokan `content-length` bertanda tangan tetap diverifikasi lewat uji koneksi dan satu uji bucket nyata sebelum aktivasi.

### Alur upload (driver s3)
1. `POST /v1/studio/uploads` (validasi kebijakan/kuota tidak berubah) → respons tetap berisi `upload_url` (PUT lewat server, kompatibel
   dengan klien lama) **ditambah** `direct { method, url, headers, expires_in, complete_url }`: presigned PUT ke kunci
   **karantina `incoming/<id>.<ext>`**, TTL 15 mnt (maks 60); `content-type` dan **`content-length` (= ukuran deklarasi) ikut
   ditandatangani** sehingga bucket sendiri menolak PUT berukuran lain. **Perilaku ini diverifikasi sekali ke bucket uji vendor terpilih sebelum aktivasi (tahap 2)** (tahap 1 hanya
   teruji terhadap S3 tiruan; bila suatu vendor mengabaikan `content-length` bertanda tangan, jaminan ukuran tetap ada di langkah 3).
2. Klien PUT langsung ke bucket (tidak melewati Cloudflare/VPS → batas 100 MB hilang), lalu `POST …/complete`.
3. Server (klaim atomik `uploads.completing_at` — hanya satu `complete`/PUT paralel yang diproses, lainnya 409; klaim basi >10 mnt
   boleh direbut; klaim dilepas bila gagal; UPDATE akhir `AND completed_at IS NULL`): HEAD objek, lalu GET dengan `If-Match: <etag HEAD>`
   (objek ditimpa di antaranya → 412) dan **jumlah byte yang benar-benar diterima harus sama dengan deklarasi**. **Ukuran harus sama dengan yang dideklarasikan** dan ≤ batas pengaturan (jika tidak: objek dibuang, 422);
   unduh ke `.part` lokal (`UploadMeter` menegakkan batas lagi), jalankan **validasi isi yang sama dengan jalur PUT** (magic byte/dimensi/
   ffprobe/durasi/min sample rate), kompaksi WebP untuk gambar non-master, lalu tulis ke `uploads/<nama>` dan hapus `incoming/`.
   Gagal validasi → objek karantina dibuang. Lifecycle bucket `incoming/` kedaluwarsa 1 hari menyapu sisa (klien yang tak pernah `complete`).
4. Rendisi hasil transcoding ikut di-mirror ke `uploads/` (write-through). UPLOAD_DIR lokal tetap ada sebagai **cache kerja**
   (ffmpeg & varian gambar butuh berkas lokal); `ensureLocal()` mengunduh dari bucket bila cache hilang.

### Kontrol akses media (tidak melemah)
- **Bucket selalu privat** (tanpa kebijakan publik, tanpa ACL publik). Peramban tidak pernah menerima URL bucket untuk media.
- Penyajian tetap lewat `GET /v1/catalog/media/:file` di catalog: daftar putih publik (`isPublicMediaFile`) vs tanda tangan HMAC
  (`verifyMediaSig`, master & rendisi Premium) **dicek sebelum** menyentuh bucket; baru kemudian berkas diambil dari cache lokal atau
  di-stream dari `uploads/` di bucket (dengan Range → 206). Hanya prefiks `uploads/` yang pernah dibaca → objek karantina tidak
  pernah tersaji sebelum divalidasi. Pratinjau 30 dtk (#8) dan token playback (#14) berada di hulu rute ini dan tidak disentuh.
- Redirect ke presigned GET (offload bandwidth) **sengaja tidak** dipakai di tahap 1: menambah satu tautan bocor-able di luar kendali
  TTL/Cache-Control kita. Dipertimbangkan lagi di tahap 2 bersama CDN, hanya untuk berkas publik.

### Yang tetap lokal (tahap 1)
Berkas branding, dokumen KYC/kontrak PDF (service platform/booking), HLS live (`LIVE_DIR`, sementara & tak bernilai arsip), cache
varian gambar, artefak offline terenkripsi, spektrum, cache demo-art, dan backup. Alasan: tiap kelompok punya pembaca lokal sendiri
(ffmpeg/Chromium/rclone) dan/atau berisi data pribadi yang keputusan lokasinya terpisah (lihat UU PDP).

### Opsi vendor (belum diputuskan)
| Opsi | Catatan |
|---|---|
| Cloudflare R2 | tanpa biaya egress; satu vendor dengan tunnel; S3-compatible; jurisdiksi/region "APAC hint", bukan jaminan lokasi di Indonesia |
| AWS S3 `ap-southeast-3` (Jakarta) | data tinggal di Indonesia; egress berbayar → perlu CDN |
| Penyedia lokal (Biznet GIO NEO, IDCloudHost, dll.) | data di Indonesia, S3-compatible; SLA/fitur lifecycle perlu diverifikasi |
- **UU PDP (UU 27/2022)**: master/sampul/rendisi adalah karya, bukan data pribadi; pengecualian: foto profil (`purpose=avatar`) dan
  berkas yang memuat identitas. Transfer lintas negara memerlukan dasar (Pasal 56: kesetaraan pelindungan/jaminan memadai) → bila
  vendor luar negeri dipilih, simpan avatar & dokumen KYC **tetap di Indonesia** (lokal/ap-southeast-3) atau catat dasar transfernya.
  Keputusan akhir milik pemilik/Legal; kode tidak mengunci vendor (hanya endpoint).

### Respons 403 dari bucket
S3/R2 tanpa izin `ListBucket` menjawab **403** (bukan 404) untuk kunci yang tidak ada, jadi 403 diperlakukan "tidak ada". Konsekuensinya
kredensial/izin yang salah tampil sebagai 404 massal. Mitigasi: setiap 403 menaikkan counter `rave_objectstore_denied_total` (di `/metrics`
catalog) dan dicatat tanpa kunci objek; **alert bila counter naik terus** (runbook: cek kunci aplikasi & izin bucket). Rekomendasi: beri kunci
aplikasi izin `s3:ListBucket` agar kunci yang tidak ada menjadi 404 sejati. Objek karantina TIDAK pernah dihapus karena hasil 403.
Negative cache ±60 dtk (maks 2000 nama) mencegah GET publik tanpa login ke nama acak menghujani bucket; dibersihkan saat upload selesai.

### Avatar & transfer lintas negara
`purpose=avatar` (foto profil) ikut ke bucket seperti upload lain. Itu data pribadi: **sebelum `STORAGE_DRIVER=s3` diaktifkan di produksi
dengan vendor luar negeri, Legal harus memutuskan dasar transfer lintas negara (Pasal 56 UU PDP)** atau avatar dipertahankan di penyimpanan
lokal/Indonesia. Kode saat ini belum memisahkan avatar; pemisahan per-purpose jadi pekerjaan tahap 2 bila keputusannya demikian.

### Kapasitas bucket (2026-12-21)
S3 tak punya API kapasitas/kuota standar. Pemakaian = jumlah ukuran objek dari `ListObjectsV2` (adaptor buatan sendiri: `listPage`/`listObjects`/`measureBucketUsage`, parser XML ringan, badan respons dibatasi 8 MiB, pagar 5000 halaman/10 menit → hasil `partial`, token tidak maju → gagal-tertutup). Dihitung job `s3-usage` di platform (bawaan 6 jam, `storage.s3_usage_interval_hours`) atau pemicu manual Super Admin (rate-limit) — tidak pernah saat request admin. Kuota diisi admin (`storage.s3_quota_gb`, 0 = tidak diketahui) karena bergantung paket vendor. `ListBucket` ditolak (403) → status `list_denied`, bukan galat fatal. Alert via metrik/Prometheus (`RaveS3QuotaNearFull`). Konsekuensi: izin `ListBucket` jadi opsional-tapi-disarankan; vendor yang menagih request List → interval dapat dinaikkan.

## Rencana tahap 2 (di luar commit ini)
1. UI/klien: web Studio, mobile, desktop memakai `direct` bila ada (progress langsung ke bucket), fallback `upload_url`.
2. Migrasi berkas lama: skrip `storage:migrate` idempoten (HEAD-bandingkan ukuran → PUT), jalankan di VPS dengan `--dry-run` dulu;
   verifikasi hitungan/ukuran, baru aktifkan `STORAGE_DRIVER=s3`; volume lokal dipertahankan sebagai cadangan sampai drill pemulihan lulus.
   **Kemajuan (2026-12-20, tahap 2a, netral vendor):** `scripts/storage-migrate.ts` + `npm run storage:migrate` selesai — `--dry-run`, `--prefix`, `--check`,
   idempoten (ukuran + MD5/ETag), konflik tidak ditimpa, tidak menghapus lokal (`--delete-local` ditunda, ditolak); `prod-preflight.sh` memeriksa variabel S3
   + uji PUT/HEAD/GET/DELETE di `_preflight/` (butir 6 sebagian). Diuji ke S3 tiruan; verifikasi ke bucket vendor terpilih (termasuk perilaku `content-length`
   bertanda tangan, butir tahap 1) tetap menunggu keputusan vendor. Prosedur: docs/DEPLOYMENT.md §Migrasi berkas lama.
3. Konsumen lokal lain (`offline.ts` artefak, `spectrum.ts`, `share.ts`, `admin.ts` pembacaan header gambar) memakai `ensureLocal`;
   eviction cache lokal (LRU/ukuran) agar disk VPS benar-benar berkurang.
   **Kemajuan (2026-12-21):** konsumen memakai `ensureLocal`; eviction LRU di balik `UPLOAD_CACHE_EVICT=1` (bawaan mati). Berkas hanya dihapus bila salinan bucket
   terbukti identik (ukuran sama + MD5 lokal == ETag MD5 polos; ETag non-MD5 dilewati kecuali opt-in `UPLOAD_CACHE_EVICT_SIZE_ONLY=1`), dengan stat ulang
   sebelum `rm`; `ofl-*`/`.part`/subfolder aman. Job panjang memakai `ensureLocal(…, { touch: 'force' })` dan umur minimum bawaan 150 mnt (> STALE_MIN 120).
   Rute media tidak men-touch (kontrak media tidak diubah): stream yang sedang berjalan tidak dilindungi khusus (lihat DEPLOYMENT.md).
   **Syarat aktivasi eviction di produksi:** (a) backup bucket aktif — versioning/object lock atau salinan ke akun/vendor kedua (butir 5), (b) drill pemulihan
   dari bucket lulus, (c) alat rollback `storage:hydrate` teruji. Tanpa ketiganya eviction tetap mati: setelah eviction, bucket adalah satu-satunya salinan.
   Lihat docs/DEPLOYMENT.md §Eviction cache lokal.
4. CDN di depan media publik (gambar, rendisi gratis) dengan domain sendiri; master/Premium tetap lewat catalog bertanda tangan.
5. Backup: salinan bucket ke vendor/akun kedua (versioning + object lock); `backup-offsite` tidak lagi menyalin volume `storage` untuk berkas
   yang sudah di bucket; update `backup-drill` dan RPO/RTO.
6. CORS bucket untuk origin web (PUT dari peramban), alert kuota/biaya, `prod-preflight` memeriksa S3 (HEAD bucket + uji tulis/hapus).


**Kemajuan (2026-12-21, #38 — konfigurasi lewat dasbor, vendor Dahono):** driver dan kredensial S3 kini dapat diatur Super Admin di Platform → Integrasi → Penyimpanan (dasbor > env, berlaku setelah restart, tanpa hot-swap), lengkap dengan uji koneksi nyata dan checklist migrasi; pemilik memilih Dahono (region Jakarta/`auto`). Menambah butir 6 sebagian (uji tulis/hapus dari dasbor); butir 4 (CDN) dan 5 (backup bucket) belum.

## Konsekuensi
- (+) Upload besar tidak lagi terkena batas Cloudflare; RAM/bandwidth catalog bebas dari upload besar; disk tidak lagi satu-satunya salinan.
- (−) Dua tempat penyimpanan selama masa transisi (cache + bucket); latensi putar pertama sedikit naik bila di-stream dari bucket jauh.
- (−) Tanda tangan SigV4 buatan sendiri = kode keamanan yang dirawat sendiri: dibatasi pada subset kecil, dikunci vektor uji AWS.
- Rollback: set `STORAGE_DRIVER=local` (atau hapus) dan restart catalog — berkas yang sudah lengkap di cache lokal tetap berfungsi;
  berkas yang hanya ada di bucket (setelah eviction tahap 2) wajib diunduh balik dengan `npm run storage:hydrate` (idempoten, verifikasi MD5) SEBELUM kembali ke `local` — karena itu eviction baru dinyalakan setelah drill + backup bucket aktif.
