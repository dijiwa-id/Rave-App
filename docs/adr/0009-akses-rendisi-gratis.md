# ADR-0009: Akses rendisi audio gratis — URL HMAC berjendela (dibulatkan) dari sesi playback, saklar bertahap

- Status: Diterima, tahap 1 (kode) selesai 2026-12-28, mode bawaan `public` (#166, P0). Peralihan `sign`/`enforce` belum. Beberapa parameter menunggu keputusan pemilik
  (lihat "Keputusan pemilik").
- Konteks: master dan rendisi Premium (AAC 320 / FLAC) hanya bisa diambil lewat URL HMAC berbatas waktu (`signMediaUrl`,
  ADR-0006 "Kontrol akses media"). Rendisi **gratis** (AAC 64 `<id>.low.m4a`, AAC 160 `<id>.normal.m4a`) masuk daftar putih publik
  (`isPublicMediaFile`) dan disajikan **tanpa tanda tangan, permanen, `public, max-age=31536000, immutable`**. Nama berkasnya
  berbasis UUIDv7 (tidak mudah ditebak), tetapi terlihat oleh klien setelah redirect `/v1/playback/stream/:id`. Siapa pun yang
  memegang URL itu bisa memutar/mengunduh lagu utuh berulang kali, di luar sesi playback, tanpa akun, tanpa jejak sesi, dan tanpa
  peluang dihitung sebagai stream. Audit audio internal 2026-12-21 menandainya P0 (kebocoran konten dan royalti).

## Peta jalur akses saat ini (main 14ef9f8)

| Lapisan | Berkas:baris | Perilaku |
|---|---|---|
| Daftar putih publik | `packages/service-kit/src/media-sign.ts:29`, `:40-42` | `FREE_RENDITION` (`.low/.normal.m4a`), gambar, audio iklan `.ad.*` tanpa tanda tangan |
| Penanda tangan | `media-sign.ts:9-15`, `:48-52` | HMAC-SHA256 `media:<path>:<exp>` dengan `MEDIA_SIGNING_SECRET`; `signProtectedMediaUrl` melewatkan berkas publik |
| Verifikasi | `media-sign.ts:17-23` | `exp` belum lewat + `timingSafeEqual`; satu kunci, tanpa batas atas `exp`, tanpa toleransi jam |
| Sesi playback | `services/playback/src/sessions.ts:52-53`, `:77-79` | TTL sesi = durasi + 10 mnt (min 15 mnt); rendisi gratis dikembalikan **apa adanya** |
| Tautan sesi | `sessions.ts:108`, `services/playback/src/util.ts:7-16` | `stream_url` = `/v1/playback/stream/<sesi>?exp&sig` (HMAC per sesi) |
| Redirect | `sessions.ts:128-135`, `:187` | verifikasi tanda tangan sesi → `302` ke `audio_url` tersimpan; pratinjau anonim **tidak** di-redirect, dipotong di server (`:136-164`) |
| Penyajian | `services/catalog/src/routes.ts:288`, `:307-311`, `:334`, `:364` | daftar putih vs `verifyMediaSig`; publik `immutable` 1 tahun, bertanda tangan `private, max-age=3600` |
| Gateway / nginx | `infra/docker/nginx/default.conf.template:49-64` | `/v1/` diproksi ke gateway tanpa cache nginx (`proxy_buffering off`); Cloudflare di depan |
| Pencatatan stream & royalti | `services/playback/src/events.ts:200-240` | dihitung dari event klien per **sesi** (pemilik sesi, batas durasi & jam, ambang `royalty.qualified_stream_seconds`) |
| Web player | `apps/web/src/stores/player.ts:185-200`, `:319` | hanya memakai `stream_url`; galat media → buat sesi baru dan lanjut di posisi yang sama (`recoveries`) |
| Desktop (Tauri) | `RAVE-Desktop-apps/src/stores/player.ts:216`, `src/lib/audioFx.ts:73-92` | hanya `stream_url` (+ `fx=1`, CORS); pemulihan sesi serupa (`player.ts:319`) |
| Mobile (Flutter) | `RAVE-Mobile-Apps/lib/player/player.dart:145-153`, `:571`, `:589` | hanya `streamUrl` lewat `just_audio`, tanpa cache berkas; pemulihan sesi (`_recoveries`) |
| Offline | `services/catalog/src/offline.ts:80-84`, `services/playback/src/offline.ts:40`, `:321` | artefak RAVEOFL1 dibuat dari berkas rendisi di sisi server (bukan HTTP); URL unduhan `.rofl` sudah bertanda tangan 6 jam |
| Spektrum | `services/catalog/src/spectrum.ts:69-92` | sumber dibaca lokal lewat `ensureLocal` (server, bukan HTTP); keluaran amplop, bukan audio |
| Iklan | `services/ads/src/serving.ts:228`, `services/ads/src/admin.ts:37` | audio kampanye `.ad.*` (publik) lewat `signProtectedMediaUrl`; tidak membaca rendisi lagu |
| Pratinjau Studio / QC | `services/catalog/src/studio.ts:764-783` | semua berkas media sudah ditandatangani 1 jam; tidak membuat sesi |
| Penjelajah Storage | `services/platform/src/storage.ts:201` | `signProtectedMediaUrl` 1 jam (Super Admin) |

Kesimpulan peta: **semua klien resmi hanya mengenal `stream_url`**; URL rendisi gratis tidak pernah dikirim di respons API publik,
hanya muncul sebagai target redirect. Konsumen server-side (offline, spektrum, transcoding) membaca berkas langsung dan tidak
bergantung pada URL publik. Jadi rendisi gratis bisa ditutup **tanpa mengubah klien**.

## Ancaman & tujuan

Ancaman (WSTG-ATHZ-02 "Bypassing Authorization Schema", OWASP API8 Security Misconfiguration; ATT&CK T1530 "Data from Cloud Storage"):
1. Tautan rendisi dibagikan/diunggah ulang (forum, bot, playlist pihak ketiga) → pemutaran tanpa akun dan tanpa sesi, permanen.
2. Scraper mengumpulkan URL rendisi lewat akun gratis lalu mengunduh katalog sekali, memakai ulang selamanya.
3. Cache bersama (Cloudflare/proksi) menyimpan berkas publik 1 tahun → menutup di origin saja belum cukup.

Tujuan tahap ini ("menengah"):
- Setiap pengambilan rendisi gratis memerlukan URL yang **diterbitkan sesi playback** dan **kedaluwarsa sendiri** dalam hitungan jam.
- Tidak ada URL media berbasis berkas yang berlaku permanen selain gambar, audio iklan, dan audio demo sintetis.
- Tetap ramah cache: semua sesi dalam satu jendela waktu menerima URL yang **identik** per berkas.
- Offline, iklan, spektrum, pratinjau anonim, Studio, dan klien lama tetap berjalan; bisa dimatikan tanpa deploy.

Bukan tujuan (risiko sisa yang diterima): pengguna sah yang merekam/mengunduh selama jendela berlaku (*stream ripping*), klien yang
sengaja tidak mengirim event play, dan URL yang masih bisa dipakai pihak lain sampai jendelanya habis. Itu ranah tahap "ketat"
(HLS terenkripsi/DRM, token terikat pengguna) di ADR terpisah.

## Opsi

| | A. URL HMAC berjendela, dibulatkan (dipilih) | B. nginx `secure_link` / `auth_request` + cookie sesi | C. Token per-play terikat pengguna | D. Proksi byte lewat playback (tanpa redirect) |
|---|---|---|---|---|
| Mekanisme | playback menandatangani `path + exp` dengan `exp` dibulatkan ke batas jendela; catalog memverifikasi | nginx memeriksa tanda tangan (MD5 `secure_link`) atau subrequest ke gateway tiap permintaan; atau cookie | token berisi user/sesi, divalidasi tiap Range | `/v1/playback/stream` mengalirkan isi berkas seperti pratinjau |
| Cache bersama | ya: 1 URL per berkas per jendela | `secure_link` ya; `auth_request` tiap Range = beban gateway | tidak (URL unik per pengguna) | tidak |
| Perubahan klien | tidak ada | cookie lintas origin (Tauri `tauri://`, `just_audio`, SameSite) rapuh | tidak ada (tetap lewat redirect) | tidak ada |
| Beban VPS 2 GB | 1 HMAC per sesi + 1 per permintaan media | `auth_request` menggandakan permintaan | sama dengan A, tanpa cache | seluruh bandwidth audio lewat proses playback (RAM/CPU) |
| Kebocoran tautan | berlaku ≤ TTL sesi + 1 jendela | ≤ jendela | ≤ TTL sesi, tetap bisa dibagikan kecuali diikat IP (rapuh di seluler) | tidak ada URL berkas sama sekali |
| Kunci | sudah ada (`MEDIA_SIGNING_SECRET`), satu tempat verifikasi | rahasia disalin ke nginx (permukaan baru), logika ganda | sama dengan A | tidak perlu |
| Kesesuaian ADR-0006 & Premium | sama persis dengan master/Premium | mekanisme kedua yang berbeda | mendekati | berbeda |

Alasan memilih **A**: menutup ancaman 1-2 dengan mekanisme yang **sudah dipakai dan teruji** untuk master/Premium (satu format, satu
verifikator), tanpa perubahan klien, tanpa komponen atau rahasia baru di nginx, murah di VPS, dan tetap memberi hit cache per jendela.
B ditolak karena cookie lintas origin desktop/mobile dan penyalinan rahasia ke nginx; `secure_link` dipertimbangkan lagi hanya bila
nanti ada CDN/edge yang memvalidasi token. C menghancurkan cache tanpa menambah banyak (URL tetap bisa dibagikan). D aman tetapi
memindahkan seluruh bandwidth audio ke proses Node pada VPS bersama; tetap dipakai hanya untuk pratinjau anonim (sudah ada).

## Keputusan (rincian)

### Format token
- Tetap format sekarang: `/v1/catalog/media/<file>?exp=<detik-unix>&sig=<base64url>` dengan
  `sig = HMAC-SHA256(K, "media:" + path + ":" + exp)`; `path` = path tanpa query. Tidak ada field baru → verifikator dan
  rute catalog tidak berubah bentuk; master/Premium/rendisi gratis memakai satu verifikator.
- Tanda tangan mengikat **path utuh** (nama berkas + kualitas), jadi tidak bisa dipakai untuk berkas lain atau kualitas lebih tinggi.
- Tidak mengikat user/IP (sengaja, demi cache); keterikatan pada pengguna ada di sesi playback yang menerbitkannya (butuh login untuk
  versi penuh, anonim hanya pratinjau terpotong yang tidak pernah di-redirect).

### Jendela & pembulatan
- Fungsi baru di service-kit, mis. `signMediaUrlWindowed(url, minTtlSec, windowSec)`:
  `exp = ceil((now + minTtlSec) / windowSec) * windowSec`, dengan `minTtlSec` = TTL sesi (durasi + 10 mnt, min 15 mnt) sehingga
  tautan **tidak pernah kedaluwarsa di tengah lagu**. Masa berlaku efektif: antara `minTtl` dan `minTtl + window`.
- Semua sesi yang dibuat dalam jendela yang sama untuk berkas dan durasi yang sama menerima URL identik → cache peramban dan
  cache bersama tetap efektif. (Durasi berbeda per lagu tidak masalah: kuncinya per berkas.)
- Usulan bawaan **`window = 3600` dtk** (rentang yang diizinkan 900-21600). Audit menyarankan 6 jam; 1 jam memperpendek umur tautan
  bocor dengan biaya cache yang kecil selama belum ada CDN. Nilai akhir = keputusan pemilik.
- Premium/master tetap memakai TTL sesi apa adanya (tanpa pembulatan) seperti sekarang; boleh diseragamkan belakangan.

### Batas atas, toleransi jam, rotasi kunci
- `checkMediaSig` menolak `exp > now + MAX_TTL_SEC` (bawaan 2 hari; mencakup unduhan offline 6 jam dan episode panjang +
  jendela). Ini pagar terhadap bug penanda tangan yang menerbitkan tautan berumur sangat panjang.
- Toleransi jam `LEEWAY_SEC` = 60 dtk di sisi verifikasi (penanda tangan playback dan verifikator catalog bisa berada di host
  berbeda kelak). Saat ini satu host, jadi skew praktis nol.
- Rotasi kunci: ganti `MEDIA_SIGNING_SECRET`; klien pulih sendiri lewat sesi baru (mekanisme `recoveries` di ketiga klien). Kunci lama
  sebagai cadangan verifikasi (`_PREVIOUS`) dibatalkan 2026-12-28: tautan kontrak, overlay OBS, dan berhenti langganan memakai kunci
  yang sama dan tetap putus, jadi manfaatnya kecil. Kunci rendisi gratis **sama** dengan master/Premium; pemisahan domain sudah ada lewat
  prefiks `media:` (berbeda dari tanda tangan sesi `<sesi>.<exp>` di `util.ts`). `MEDIA_SIGNING_SECRET` wajib diganti dari bawaan dev
  di produksi (sudah dicek `config.ts:61`).

### Cache-Control & cache bersama
- Rendisi gratis bertanda tangan: `Cache-Control: public, max-age=R` dengan `R = exp - now` (dibatasi ≥ 0). Salinan di
  cache bersama kedaluwarsa **bersamaan** dengan tokennya, sehingga cache tidak memperpanjang umur tautan. Tanpa `immutable`.
  Permintaan tanpa tanda tangan hanya `max-age=3600` di semua mode: bila platform mati saat catalog start, saklar sesaat terbaca
  `public`, dan salinannya tidak boleh menetap 1 tahun di cache bersama.
- Master/Premium tetap `private, max-age=3600` (tidak berubah).
- Kunci cache Cloudflare (level standar) memuat query string, jadi URL berjendela = satu entri per berkas per jendela. **Tidak**
  memakai "abaikan query string" untuk `/v1/catalog/media/*`: itu akan menyajikan berkas ke permintaan tanpa token.
- Kelak bila ada CDN dengan validasi token di edge, kunci cache boleh tanpa token **hanya** jika edge memverifikasi tanda tangan
  sebelum menyajikan (ADR CDN terpisah, keputusan vendor/biaya pemilik).
- Salinan lama yang sudah di-cache bersama dengan `immutable` 1 tahun harus dibersihkan saat beralih ke `enforce` (lihat rollout).
  Salinan di peramban pengguna tidak bisa ditarik; itu hanya berkas yang sudah mereka putar dan bukan tautan baru.

### Saklar & kompatibilitas klien lama
- Pengaturan Super Admin (teraudit lewat riwayat pengaturan platform) `streaming.free_rendition_access`:
  - `public` — perilaku sekarang (rollback penuh).
  - `sign` — playback menandatangani rendisi gratis; catalog **masih menerima** tanpa tanda tangan, tetapi menghitungnya (metrik).
  - `enforce` — catalog mewajibkan tanda tangan untuk `.low/.normal.m4a` (sama dengan master/Premium).
  ditambah `streaming.free_url_window_seconds` (900-21600, bawaan 3600). Keduanya dibaca playback & catalog dari pengaturan, tanpa deploy.
- `isPublicMediaFile` menjadi sadar mode: di `enforce`, rendisi gratis keluar dari daftar putih; gambar, audio iklan `.ad.*`, dan
  `demo-audio` tetap publik.
- Klien lama: web, desktop 0.5.x, dan mobile 0.4.x hanya memakai `stream_url` dan memiliki pemulihan sesi → **tidak butuh rilis baru**.
  Satu-satunya kasus transisi: tab yang menahan URL rendisi publik dari redirect lama lalu meminta Range setelah `enforce` → 403 →
  pemulihan otomatis membuat sesi baru. Masa transisi `sign` ≥ 48 jam (melebihi umur sesi terpanjang) sebelum `enforce`.

### Dampak per fitur
- **Offline (desktop/mobile)**: tidak terdampak. Artefak dibuat dari berkas rendisi di sisi server (`resolveOfflineSource` →
  `source_file`), unduhan `.rofl` sudah bertanda tangan 6 jam, pemutaran offline didekripsi lokal. Tes regresi tetap wajib.
- **Iklan**: tidak terdampak; audio kampanye adalah berkas `.ad.*` yang tetap publik (konten siaran, bukan karya berhak cipta).
- **Spektrum**: tidak terdampak; worker membaca berkas lokal/bucket, bukan URL HTTP.
- **Pratinjau anonim**: tetap dipotong di server; `audio_url` tersimpan di sesi kini bertanda tangan dan diambil server-ke-server
  selama sesi masih berlaku.
- **Studio/QC & penjelajah Storage**: sudah menandatangani semua berkas media; di `enforce`, `signProtectedMediaUrl` ikut
  menandatangani rendisi gratis (berbeda TTL, tidak masalah).
- **Embed/share publik & SEO**: halaman bagikan (`share.ts`) hanya memuat metadata dan sampul (gambar tetap publik); tidak ada
  `og:audio` maupun pemutar embed audio RAVE. Bila kelak ada embed, ia wajib memakai sesi playback (anonim = pratinjau terpotong),
  **bukan** URL berkas. Media tidak diindeks (tidak ada di sitemap).
- **Episode podcast**: rendisi episode memakai berkas `.low/.normal.m4a` yang sama → ikut ditutup (keputusan pemilik bila ada
  episode yang ingin didistribusikan bebas, mis. RSS kelak; itu jalur terpisah, bukan pengecualian di daftar putih).
- **Data demo/URL eksternal**: dikembalikan apa adanya (tidak berubah).

### Metrik & audit
- Catalog: `rave_media_requests_total{class="free_rendition|premium|master|image|ad", auth="public|signed|unsigned|invalid|expired"}`
  (tanpa nama berkas, user, atau IP → tanpa PII, kardinalitas kecil). Di mode `sign`, `unsigned` adalah sinyal klien/tautan lama.
- Alert `warn`: rasio `invalid` melonjak (salah konfigurasi kunci setelah rotasi, atau upaya pemalsuan) dan `unsigned` tetap tinggi
  setelah `enforce` + 48 jam (klien/tautan lama yang tidak pulih). Salinan di cache bersama tidak terlihat di metrik origin, karena itu
  purge cache adalah langkah rollout tersendiri.
- Playback (opsional, tahap berikutnya): rasio sesi tanpa event `start` per pengguna untuk deteksi penyalahgunaan sesi.
- Perubahan saklar dan rotasi kunci tercatat: saklar lewat audit pengaturan platform (siapa, kapan, alasan); rotasi kunci dicatat
  di log operasi rilis (bukan nilai kuncinya).

## Rollout bertahap & rollback

1. **Kode** (mode bawaan `public`, tidak ada perubahan perilaku): penanda tangan berjendela, batas
   atas `exp`, toleransi jam, mode di `isPublicMediaFile`, Cache-Control `R`, metrik. Deploy.
2. **`sign`** di staging/prod-local → e2e + uji manual desktop/mobile (putar, seek, jeda lama, iklan, unduh offline). Lalu produksi
   demo; pantau `unsigned` dan galat playback ≥ 48 jam.
3. **Pembersihan cache bersama**: periksa apakah Cloudflare menyimpan `.m4a` (header status cache pada satu permintaan uji ke berkas
   sintetis); bila ya, purge prefiks `/v1/catalog/media/` untuk `.m4a` tepat setelah `enforce`. Tindakan di akun Cloudflare milik
   pemilik (bukan pengujian terhadap vendor).
4. **`enforce`**. Pantau 403 media, `playback_start` gagal (RUM), dan `recoveries`.
5. **Rollback**: ubah pengaturan ke `sign` atau `public` (berlaku tanpa deploy). Kode tetap kompatibel dengan ketiga mode.

## Rencana tes
- **Unit (service-kit)**: `exp` jatuh di batas jendela dan ≥ `now + minTtl`; dua tanda tangan dalam jendela sama → URL identik;
  verifikasi kunci, tolak kedaluwarsa, tolak `exp` di atas batas, toleransi 60 dtk, path berbeda/kualitas lain ditolak;
  `isPublicMediaFile` per mode (gambar, `.ad.*`, demo tetap publik di `enforce`).
- **Unit (catalog route)**: `enforce` → rendisi gratis tanpa/rusak/kedaluwarsa tanda tangan = 403, bertanda tangan = 200/206 dengan
  `max-age` ≤ sisa berlaku; `sign` → tanpa tanda tangan tetap 200 + metrik; jalur bucket s3 (`routes.ts:315-337`) memverifikasi
  sebelum menyentuh bucket.
- **Unit (playback)**: `POST /v1/playback/sessions` → target redirect rendisi gratis bertanda tangan sesuai mode; pratinjau anonim
  tetap terpotong dan tidak pernah 302; Premium/master tidak berubah.
- **pg**: alur sesi → event `start/progress/complete` tetap memenuhi kualifikasi royalti; purge sesi tidak terpengaruh `audio_url` bertanda tangan.
- **e2e**: putar lagu gratis (web) dari awal, seek, jeda; jeda iklan; unduh offline; spektrum tampil; permintaan langsung ke berkas
  rendisi tanpa tanda tangan → 403 di `enforce`; rollback ke `public` → 200.
- **Manual (rave-qa)**: desktop & mobile versi terpasang (tanpa rilis baru): putar online, pulih setelah jeda > TTL, offline.

## Keputusan pemilik
1. Lebar jendela (`streaming.free_url_window_seconds`): usulan 1 jam (audit: 6 jam).
2. Tanggal beralih `sign` → `enforce` dan izin purge cache Cloudflare untuk media `.m4a`.
3. Episode podcast ikut ditutup (usulan: ya) atau ada distribusi bebas (RSS) yang perlu jalur sendiri.
4. Embed/pemutar publik di situs pihak ketiga: belum ada; bila diinginkan, hanya lewat sesi (pratinjau anonim).
5. Jadwal rotasi rutin `MEDIA_SIGNING_SECRET` (usulan: tiap 6 bulan + segera bila terindikasi bocor).

## Konsekuensi
- (+) Tautan rendisi gratis tidak lagi permanen; setiap pemutaran penuh berawal dari sesi playback milik pengguna yang login.
- (+) Satu mekanisme tanda tangan untuk semua audio; rotasi kunci memutus sesi putar sesaat (pulih otomatis).
- (-) Hit cache bersama per jendela, bukan per tahun; byte origin sedikit naik (diukur lewat metrik sebelum `enforce`).
- (-) Risiko sisa: tautan bisa dibagikan selama ≤ TTL sesi + 1 jendela; *stream ripping* oleh pengguna sah tetap mungkin. Ditutup di
  tahap "ketat" (HLS terenkripsi/DRM, token terikat pengguna, CDN dengan validasi token) — ADR terpisah.
