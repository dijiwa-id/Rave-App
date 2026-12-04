# Analisa Implementasi Arsitektur Audio RAVE — TDD Audio Pipeline, DSP & FPGA

Status: **analisa keputusan** (4 Des 2026). Sumber: `Dokumentasi/TDD_Audio_Pipeline_DSP_dan_FPGA.docx` (v1.0, 23 Nov 2026)
dibandingkan dengan **kode RAVE saat ini** (dibaca langsung: `services/catalog/src/audio.ts`, `packages/domain/src/audio.ts`,
`spectrum.ts`, `services/live/src/media.ts`, `services/playback/src/*`, `packages/domain/src/settings.ts`, `docs/*`).
Tujuan: menilai **efisiensi biaya dan nilai ekonomis** tiap bagian TDD, apa yang layak dikerjakan sekarang, apa yang ditunda, dan risikonya.

> **Catatan angka.** Semua angka biaya adalah **model dengan asumsi eksplisit** (Bagian 2 & Lampiran), bukan pengukuran. Harga CDN/egress,
> kurs, jam dengar, dan rasio Premium harus diganti dengan data/penawaran vendor sebelum dipakai untuk keputusan anggaran.
> Bagian yang berasal dari kode adalah fakta; bagian yang berasal dari pengetahuan industri ditandai *(industri)* dan perlu diverifikasi.

---

> **Status implementasi (4 Des 2026):** Tahap 0 dikerjakan — loudness terukur, QC master (upsample/padding/true peak), default plafon lossless `16_44`,
> laporan estimasi egress, pembersihan `.part`. Belum: Opus, HLS/CMAF, stem, SRT/LL-HLS (Tahap 1–2). Lihat CHANGELOG "audio — efisiensi bandwidth & storage".

## 1. Ringkasan eksekutif

**Kesimpulan satu kalimat:** ambil *lapisan perangkat lunak* TDD (quality gate, loudness, kebijakan kualitas/codec, stem secara selektif),
**tunda FPGA SmartNIC dan watermark forensik real-time**, karena nilai ekonomisnya terbesar ada di **biaya egress/bandwidth**, bukan di komputasi audio.

| # | Komponen TDD | Rekomendasi | Alasan singkat | Prioritas |
|---|---|---|---|---|
| 1 | Normalisasi loudness EBU R128 (−14 LUFS) | **Kerjakan sekarang** | Pengaturan & kolom DB & klien sudah ada, tetapi **tidak ada yang menghitungnya** (nilai selalu 0 untuk unggahan nyata) | P0 |
| 2 | Quality gate: anti-upsampling, bit-depth palsu, true peak, MD5 FLAC | **Kerjakan sekarang** | Mencegah master "palsu" 24/96 membengkakkan storage & bandwidth 3×–9× tanpa nilai; melindungi klaim "Studio Master"; FFT sudah ada (`spectrum.ts`) | P0 |
| 3 | Kebijakan tier/codec (Opus, batas lossless) | **Kerjakan sekarang (konfigurasi + uji)** | Egress adalah biaya terbesar; default `losslessCap = 24_96` berpotensi **merugi per pengguna** | P0 |
| 4 | Pengiriman CMAF/HLS untuk VOD | Tahap 2 (setelah ada CDN & klien native) | Berkas progresif + Range sudah efisien; HLS baru bernilai untuk ABR & DRM sungguhan | P2 |
| 5 | Stem separation (karaoke/latihan) | **Pilot selektif** | Diferensiasi Premium nyata; biaya GPU kecil; **risiko hak cipta/izin pencipta** | P1 |
| 6 | Live: SRT ingest + LL-HLS software | Tahap 2 | Latensi sekarang ±4–15 dtk; 1,18 dtk **tidak** butuh FPGA | P2 |
| 7 | Watermark forensik per-pengguna real-time | **Tunda**; jika perlu pakai A/B watermark vendor untuk kasus sempit | Memecah cache CDN, bertentangan dengan "bit-perfect", riset tingkat tinggi, isu UU PDP | P3 |
| 8 | FPGA SmartNIC 100GbE | **Jangan lakukan** sebelum ada bukti (gerbang keputusan Bagian 8) | Trafik RAVE di 500 ribu MAU ≈ 3 Gbps rata-rata; satu port 100GbE sudah ±30× lebih besar dari kebutuhan; capex + talenta tidak terbayar | — |

**Dampak ekonomi terukur (model, 500.000 MAU, USD 0,02/GB):** egress dasar ≈ **1,03 PB/bln ≈ Rp 330 jt/bln**; dengan Opus untuk tier hemat dan
plafon lossless 16/44,1 turun menjadi **≈ 0,64 PB ≈ Rp 205 jt/bln** → **hemat ≈ Rp 125 jt/bln (≈ 38%)**, tanpa perangkat keras baru.
Hemat tersebut jauh melampaui seluruh manfaat FPGA yang diklaim TDD.

---

## 2. Metodologi & asumsi

| Asumsi (ganti dengan data nyata) | Nilai model |
|---|---|
| Kurs | Rp 16.000 / USD |
| Harga egress CDN efektif (APAC/Indonesia) | USD 0,01 / 0,02 / 0,05 per GB (skenario rendah/tengah/tinggi) |
| Jam dengar per MAU | 25 jam/bln |
| Rasio Premium | 5% dari MAU |
| Bagi hasil royalti | 65% pemegang hak (default `royalty.rightsholder_share_pct`), sisa 35% ke platform |
| Harga Premium Individu | Rp 49.900 termasuk PPN 11% → DPP Rp 44.955 (default `subscription.price_individual_idr`) |
| Bitrate rata-rata | AAC 64/160/320 kbps; FLAC 16/44,1 ≈ 900 kbps; FLAC 24/96 ≈ 3.000 kbps; Opus 96/128/192 |
| Campuran dengar Premium — kebijakan sekarang | 40% lossless (15% dari porsi itu 24/96), 30% AAC 320, 30% AAC 160 |
| Campuran dengar Free — kebijakan sekarang | 100% AAC 160 (`streaming.free_max_quality = normal`) |

Rumus: `GB/jam = kbps × 3600 / 8 / 1e6`.

---

## 3. Baseline: apa yang sebenarnya ada di RAVE (fakta kode)

| Area | TDD mengasumsikan | RAVE saat ini |
|---|---|---|
| Stack orkestrasi | Worker Go + Redis Streams | **Node/TypeScript** microservices, event bus Postgres (outbox), `ffmpeg` via `child_process` (`catalog/src/audio.ts`), antrean job in-process, `transcoding.max_concurrent_jobs` default 2 |
| Rendisi | FLAC 24/192, FLAC 16/44, Opus/AAC, stem Opus | AAC-LC 64/160/320 (`.m4a`), FLAC dibatasi `streaming.lossless_max_resolution` (default **24/96**), mode `on_demand`; master FLAC dalam batas dipakai ulang tanpa salinan kedua |
| Pengiriman VOD | CMAF 4 dtk + HLS/DASH + CENC DRM | **Berkas progresif** `/v1/playback/stream/:id` bertanda tangan + HTTP Range; tidak ada `.m3u8/.mpd` untuk VOD; `transcoding.segment_seconds` **tidak dipakai kode mana pun** |
| Loudness | EBU R128 + ReplayGain | Pengaturan `transcoding.loudness_target_lufs` / `true_peak_dbtp` ada tetapi **tidak ada pengguna di kode**; kolom `tracks.loudness_gain_db` hanya diisi **seed**; klien menerapkan nilai itu (`audioFx.setLoudness`) → untuk unggahan nyata selalu 0 (sejalan dengan temuan GO-LIVE-AUDIT C1) |
| QC master | CRC/MD5, STFT anti-upsampling, true peak 4× | Hanya probe metadata (`probeAudio`): minimum sample rate & bit depth, label peringatan lossy. **Tidak ada** deteksi upsampling/bit-depth palsu/clipping/MD5 |
| Spektrum | — | `packages/domain/src/spectrum.ts`: FFT radix-2 TypeScript murni untuk LCD pemutar (32 pita 40 Hz–16 kHz) — **fondasi yang bisa dipakai ulang** untuk QC |
| Stem / karaoke | 4 stem Demucs, adaptation set sinkron | Tidak ada (hanya lirik LRC) |
| Watermark | Per-sesi 64-bit, real-time di FPGA | Tidak ada. Unduhan offline: artefak AAC terenkripsi `RAVEOFL1` + lisensi Ed25519 per perangkat, **bukan DRM penuh** (ADR-0004) |
| Live | SRT, LL-CMAF 200 ms, 1,18 dtk | RTMP (node-media-server) → satu proses `ffmpeg` per siaran → HLS segmen 1/2/4 dtk (`live.latency_mode`): **±4 / ±8 / ±15 dtk**, audio AAC 128k, batas `live.max_concurrent` = 5 |
| Infrastruktur | 4 server FPGA, CDN HTTP/3 global | Demo VPS 2 vCPU / 2 GB / 40 GB; uji beban 359 RPS (TTFA p95 278 ms) **tanpa byte media dari CDN**; katalog uji 40 lagu / 8 artis |

Implikasi: RAVE masih pra-peluncuran; TDD menargetkan skala 500 ribu MAU → 150 ribu pendengar serentak. Jarak ke FPGA adalah **2–3 orde besaran** dan
beberapa keputusan produk (CDN, DRM, codec) belum diambil.

---

## 4. Analisa mendalam per komponen

### 4.1 Quality gate & anti-upsampling (TDD §2.1) — **ambil**

**Nilai ekonomi langsung, bukan hanya reputasi.** Master "24/96" yang sebenarnya CD 16/44,1 yang di-upsample, atau MP3 yang dikonversi ke FLAC,
membuat RAVE menyimpan dan mengirim data yang tidak membawa informasi:

- FLAC 24/96 ≈ 3.000 kbps vs 16/44,1 ≈ 900 kbps → **±3,3× storage & egress** per jam untuk konten identik.
- Dengan default `losslessCap = 24_96`, setiap lagu hi-res palsu menanggung biaya itu pada setiap putar Premium.

**Implementasi realistis di RAVE (TypeScript + ffmpeg, tanpa Go/C++):**
1. **Integritas**: `ffmpeg -v error -i master -f null -` (decode penuh; kode keluar ≠ 0 / stderr → tolak). Untuk FLAC, bandingkan MD5 `STREAMINFO` (`metaflac`/`flac -t`).
2. **Bit-depth efektif**: histogram sampel / deteksi LSB nol (24-bit yang sebenarnya 16-bit) dan **sample-rate efektif** dari energi spektral di atas Nyquist rendah.
3. **Brick-wall cutoff**: gunakan FFT `spectrum.ts` (naikkan ke 4096-pt, jendela Hann) untuk mengukur kemiringan roll-off di 15–22 kHz; tanda 16 kHz / 19–20 kHz = jejak MP3/AAC.
4. **True peak**: `ffmpeg -af ebur128=peak=true` (4× oversampling) → peringatan bila > −1 dBTP.
5. **Kebijakan**: jangan sekadar mencabut lencana — **simpan rendisi pada resolusi sebenarnya** (turunkan label/rendisi 24/96 palsu ke 16/44,1) dan catat `quality_flags` di `uploads.audio_meta`.

**Risiko:** *false positive* (musik bernuansa lo-fi/synth bersuara terbatas pita dituduh upsample) → butuh ambang konservatif, mode "tandai & minta konfirmasi artis", dan
kanal banding. Biaya CPU ±beberapa detik/lagu (sekali per unggah) — tidak signifikan.

### 4.2 Normalisasi loudness (TDD §2.2) — **ambil, paling murah**

Kondisi: semua "pipa" sudah ada; hanya **penghitungnya** yang hilang. Rancangan:

- Saat `transcodeJob`, jalankan pass analisis `ffmpeg -i master -af ebur128=peak=true -f null -` (atau `loudnorm=print_format=json`) → `I` (LUFS), `LRA`, `TP`.
- `loudness_gain_db = clamp(target − I, …)` dan batasi agar `TP + gain ≤ true_peak_dbtp` → simpan di `tracks.loudness_gain_db` (kolom & klien sudah ada).
- **Tidak mengubah sampel** (ReplayGain-style) sehingga mode bit-perfect tetap utuh; normalisasi hanya di klien.
- Sertakan **iklan** (kampanye audio) pada target yang sama agar tidak ada lonjakan volume saat jeda iklan.

Nilai: pengalaman konsisten antar-lagu (retensi/penurunan *skip*, mengurangi keluhan), memenuhi klaim produk yang sebelumnya ditarik (GO-LIVE-AUDIT C1), dan memberi **laporan QC gratis ke artis**
(LUFS/LRA/true peak) sebagai nilai tambah Studio. Biaya: +1–3 dtk CPU per lagu. Risiko rendah; target −14 LUFS lazim di layanan streaming besar *(industri)*,
sedangkan sebagian layanan memakai −16; jadikan target tetap setting.

### 4.3 Tier, codec & ekonomi bandwidth (TDD §2.4) — **inti nilai ekonomi**

**Fakta model (per jam dengar):**

| Profil | GB/jam | GB/bln (25 jam) | Biaya/bln @ USD 0,01 / 0,02 / 0,05 |
|---|---:|---:|---|
| AAC 64 / HE | 0,029 | 0,72 | Rp 115 / 230 / 576 |
| Opus 96 | 0,043 | 1,08 | Rp 173 / 346 / 864 |
| AAC 160 | 0,072 | 1,80 | Rp 288 / 576 / 1.440 |
| AAC 320 | 0,144 | 3,60 | Rp 576 / 1.152 / 2.880 |
| FLAC 16/44,1 | 0,405 | 10,1 | Rp 1.620 / 3.240 / 8.100 |
| **FLAC 24/96** | **1,350** | **33,8** | **Rp 5.400 / 10.800 / 27.000** |

**Margin per pelanggan Premium:** DPP Rp 44.955 × 35% bagian platform ≈ **Rp 15.700/bln** (≈ USD 0,98) **sebelum** biaya gateway, server, support, pajak penghasilan.
Jika maksimal 25% bagian platform boleh dipakai untuk delivery (≈ Rp 3.900):

| USD/GB | AAC 160 | AAC 320 | FLAC 16/44 | FLAC 24/96 |
|---|---:|---:|---:|---:|
| 0,01 | 341 jam | 171 jam | 61 jam | 18 jam |
| 0,02 | 171 jam | 85 jam | 30 jam | **9 jam** |
| 0,05 | 68 jam | 34 jam | 12 jam | **3,6 jam** |

**Temuan penting:** pada harga egress tengah, pelanggan yang mendengar hi-res 24/96 lebih dari ±9 jam/bln melewati anggaran delivery; di 25 jam/bln biaya delivery
hi-res (≈ Rp 10.800) **hampir sama dengan 70% seluruh bagian platform** dari langganan itu. Default produk `streaming.lossless_max_resolution = 24_96` karenanya **berpotensi merugi per pengguna aktif**
kecuali CDN murah atau hi-res menjadi tier berharga lebih tinggi.

**Skenario agregat (5% Premium, 25 jam/bln, tanpa CDN-cache-hit pengurang karena egress CDN ditagih di edge):**

| MAU | Dasar (kebijakan sekarang) | Optimal (Opus 96 untuk Free; cap 16/44,1; Opus 192/128 untuk 'high/normal') | Selisih/bln @ USD 0,02 |
|---|---|---|---|
| 100.000 | 0,21 PB → Rp 66 jt | 0,13 PB → Rp 41 jt | ≈ Rp 25 jt |
| 500.000 | 1,03 PB → Rp 330 jt | 0,64 PB → Rp 205 jt | ≈ **Rp 125 jt** |
| 1.000.000 | 2,06 PB → Rp 661 jt | 1,28 PB → Rp 410 jt | ≈ Rp 250 jt |

Rekomendasi konfigurasi (tanpa kode baru): `streaming.lossless_max_resolution = 16_44` sebagai default; hi-res 24/96 hanya **tier/add-on terpisah** (lihat 4.9) dengan harga yang menutup biaya.

**Pengungkit lain (urut dampak):**
1. **Opus** untuk tier hemat & normal: kualitas setara AAC pada bitrate lebih rendah *(industri)*; Opus 96–128 kbps ≈ AAC 128–160. **Wajib diuji per perangkat**: dukungan Opus dalam kontainer MP4 di Safari/iOS dan perangkat lama beragam → siapkan fallback AAC.
2. **Unduhan offline** (sudah ada, ADR-0004): setiap pemutaran ulang offline = egress nol; dorong unduhan di Wi-Fi.
3. **ABR otomatis**: turunkan kualitas bila jaringan buruk (mengurangi egress & *rebuffer*).
4. **Kontrak CDN berkomit** (bukan on-demand) dan caching berbasis `Cache-Control: immutable` untuk berkas rendisi (sudah dipakai untuk rendisi gratis).
5. **Storage bukan masalah**: ±60 MB/lagu (master + AAC 64/160/320) → 1 juta lagu ≈ 60 TB ≈ USD 0,9–1,4 ribu/bln (object storage, USD 0,015–0,023/GB-bln). "Hanya satu master + resampling FPGA" (TDD §3.1) menghemat sebagian kecil dari angka ini.

### 4.4 CMAF/HLS/DASH + CENC (TDD §2.4) — **tahap 2**

- Untuk **audio saja**, berkas progresif + Range yang ada sudah cache-friendly dan TTFA kecil (p95 278 ms pada uji beban, belum termasuk CDN). Manfaat segmentasi: **ABR di tengah lagu**, prefetch granular, ukuran cache edge terkontrol, dan jalur untuk DRM.
- "Hemat 50% storage panas" pada TDD benar *hanya jika* RAVE memang menyajikan HLS **dan** DASH; RAVE tidak punya keduanya untuk VOD, jadi penghematan itu belum ada untuk dihemat.
- **CENC "AES-128" bukan DRM.** DRM sungguhan (Widevine/FairPlay/PlayReady) memerlukan layanan lisensi (vendor/biaya per lisensi atau perangkat lunak server), integrasi klien, dan sertifikasi. ADR-0004 sudah jujur menyatakan unduhan offline **bukan DRM penuh**. Putuskan dulu apakah label/distributor RAVE mensyaratkan DRM sebelum menanggung biayanya.
- Rekomendasi: aktifkan setelah CDN & klien native (Flutter/Tauri) matang; pakai `transcoding.segment_seconds` yang kini yatim.

### 4.5 Stem separation (TDD §2.3) — **pilot selektif**

**Nilai:** fitur Premium yang sulit ditiru (karaoke, mode latihan musisi), cocok dengan basis artis independen RAVE; peluang B2B (kafe/karaoke) dan produk bagi artis (stem untuk remix/latihan).

**Biaya (estimasi, perlu benchmark):** model sekelas Demucs di GPU kelas T4/L4 memproses lagu 4 menit dalam orde belasan detik → ±USD 0,001–0,01 per lagu; satu katalog 1 juta lagu ≈ USD 1–10 ribu **sekali**.
Penyimpanan stem: ±15 MB/lagu (4× Opus 128) → 15 TB untuk 1 juta lagu → **buat sesuai permintaan/untuk lagu populer saja** (pola `on_demand` seperti lossless).

**Risiko utama bukan teknis, melainkan hukum & kualitas:**
- Stem adalah turunan (transformasi) rekaman dan komposisi; kemungkinan perlu **persetujuan pemegang hak** (UU 28/2014 tentang Hak Cipta) — konsultasi legal; gunakan flag izin per lagu seperti `offline_allowed` (mis. `stems_allowed`, default **mati**).
- Kualitas ML: artefak (*bleeding*) pada musik padat; perlu label "AI-generated" dan ekspektasi yang jujur.
- Lisensi bobot model dan data pelatihan harus diperiksa untuk penggunaan komersial.
- Biaya GPU tidak ada di VPS 2 GB → butuh worker GPU terpisah (sewa per jam/spot) dan antrean terpisah dari `transcodeJob`.

### 4.6 Watermark forensik real-time (TDD §3.1 blok 4) — **tunda**

Masalah mendasar pada rancangan TDD:
1. **Menghancurkan cache CDN.** Jika tiap pengguna menerima byte audio unik (ID sesi/pengguna tertanam), tidak ada segmen yang bisa di-cache bersama → seluruh trafik harus keluar dari origin. Itu bertentangan dengan arsitektur "Edge CDN HTTP/3" milik dokumen yang sama. Praktik industri video: **A/B watermarking** (dua varian segmen; urutan A/B per pengguna membentuk ID) agar tetap cache-friendly *(industri)*.
2. **Bertentangan dengan QA "bit-perfect 100% identik".** Watermark mengubah sampel; tier lossless tidak lagi identik dengan master. Klaim "Studio Master bit-perfect" dan "forensic watermark" tidak bisa berlaku bersamaan pada tier yang sama.
3. **Ketahanan 99,5% setelah kompresi + rekaman mikrofon dalam 15 dtk** adalah target riset tingkat tinggi; vendor komersial ada tetapi berlisensi mahal dan sulit divalidasi.
4. **UU PDP:** ID pengguna tertanam di audio adalah data pribadi → perlu dasar pemrosesan, pemberitahuan, retensi, dan prosedur pembukaan identitas.
5. Manfaat ekonomi tidak teruji: berapa kerugian pembajakan/stream-ripping RAVE? Belum ada data.

Alternatif murah yang sudah searah dengan kode: deteksi anomali stream (fraud/royalti), pembatasan lisensi offline per perangkat, dan — bila benar-benar perlu — watermark **A/B vendor** hanya untuk konten bernilai tinggi (siaran konser bertiket, rilis eksklusif pra-rilis).

### 4.7 FPGA SmartNIC (TDD §3, Bagian 5) — **jangan, sampai ada bukti**

**Kebutuhan kapasitas riil:**
- Rata-rata egress model 500 ribu MAU ≈ **3,2 Gbps** (1,03 PB/30 hari); puncak ±3× ≈ 10 Gbps; 1 juta MAU ≈ 6,4 Gbps rata-rata / ±20 Gbps puncak. **Satu port 100 GbE ≈ 5–30× lebih besar dari total trafik**, bahkan tanpa CDN.
- 150 ribu pendengar serentak × ±0,25 Mbps ≈ 37 Gbps → hanya terjadi pada ±1,5–3 juta MAU (rasio serentak/MAU ±5–10% *(industri)*), dan itu pun sebagian besar dilayani **CDN edge**, bukan origin.

**Fungsi FPGA yang diklaim vs alternatif murah:**

| Fungsi | FPGA | Alternatif lebih murah |
|---|---|---|
| Resampling 192→44,1 on-the-fly untuk 10.000 stream | 112,9 GMAC/s (≈ 226 GFLOP/s) | **Pra-render sekali** per lagu (biaya compute ±beberapa detik, storage murah); atau satu server CPU AVX2/AVX-512 (±15% kapasitasnya) |
| Terminasi TLS 1.3 / enkripsi 100 Gbps | AES-GCM di silikon | **kTLS + AES-NI** atau offload NIC komersial (ConnectX-class) — praktik pengirim video berskala besar *(industri)*; atau CDN yang menanggungnya |
| Packet pacing 4 ns | RTL kustom | `fq`/pacing kernel & dukungan pacing QUIC/NIC |
| Live DSP (EQ, DRC, limiter, HRTF) 256 kanal | RTL | Software (SIMD): beban satu kanal 96 kHz stereo jauh di bawah satu inti; HRTF konvolusi FFT mudah di CPU |
| Watermark line-rate | RTL | tidak perlu (lihat 4.6) |

**Ekonomi FPGA:** capex ±USD 8–15 ribu/kartu *(estimasi harga list; verifikasi vendor)* → 4 kartu ≈ **USD 32–60 ribu**, belum termasuk server host, listrik/colocation, dan
**talenta RTL/HLS** (±8 engineer-tahun dalam rencana 24 bulan TDD; sumber daya langka di Indonesia). Manfaat terbaik yang masuk akal ≈ menggantikan 1–2 server → **ROI negatif** pada skala yang dibahas.

**Kontradiksi dalam TDD sendiri yang memperlemah kasus FPGA:**
- Budget latensi live: komponen FPGA < 28 µs dari total 1.180 **ms**; yang mendominasi adalah paket 200 ms + jitter buffer klien 650 ms. FPGA **tidak** berkontribusi pada target < 1,5 dtk.
- Alokasi silikon 89% LUT / 95% DSP / 97% memori pada 300–322 MHz: penggunaan setinggi itu hampir mustahil menutup *timing* dan *routing*; praktik umum menyisakan jauh lebih banyak. "Margin routing 11%" bukan margin yang aman.
- "NVMe-oF P2P + kernel bypass" tidak menyebut **siapa yang menjalankan stack QUIC/HTTP/3** — tumpukan QUIC penuh di FPGA belum matang secara komersial *(industri)*; tanpa itu CPU tetap di jalur data.
- Jadwal 24 bulan (bulan 1–6 C++ → 10–15 HLS → 16–24 shell) tanpa anggaran, tanpa tim, dan tanpa kriteria berhenti.

**Yang layak dipertahankan dari Bagian 5 TDD:** strategi **golden reference model** (algoritma DSP dalam modul C++20/Rust bersih dengan vektor uji) — berguna walau FPGA tidak pernah dibangun, karena memberi pustaka cepat yang dapat dipanggil dari Node (N-API/proses sidecar) dan matriks QA (THD+N, SNR, ±0,1 LUFS).

### 4.8 Siaran konser langsung (TDD §4) — **tahap 2, tanpa FPGA**

- **Latensi sekarang** ±4–15 dtk (HLS 1/2/4 dtk, `live.latency_mode`). Target TDD 1,18 dtk adalah **LL-CMAF/LL-HLS yang dituning** + SRT + jitter buffer 600–650 ms; di jaringan seluler sungguhan, LL-HLS lazim berada di 2–5 dtk *(industri)*; di bawah 2 dtk biasanya WebRTC/MoQ. Putuskan **apakah produk butuh <2 dtk**: untuk konser audio dengan chat, ≤5 dtk umumnya cukup.
- **SRT** menggantikan RTMP memberi ketahanan paket hilang dan dukungan codec lebih luas (FLAC/Opus); `ffmpeg` mendukung SRT bila dibangun dengan libsrt (**verifikasi build `ffmpeg-static` yang dipakai**) → perubahan kecil pada `services/live`.
- **Ekonomi live sangat sehat dan tidak dibatasi hardware:** 5.000 penonton × AAC 128 × 2 jam ≈ 0,58 TB ≈ **Rp 0,2 jt**; bahkan 96 kHz lossless 3 Mbps ≈ 13,5 TB ≈ **Rp 4,3 jt**, kecil dibanding pendapatan tiket (5.000 × Rp 50 ribu = Rp 250 jt). Hambatan sebenarnya: **jumlah siaran serentak** (default 5, satu proses ffmpeg per siaran, VPS 2 vCPU), keandalan ingest, dan skala *fan-out* CDN.
- Fitur bernilai: **tier lossless live** untuk pemegang tiket premium (add-on), tanpa FPGA.

### 4.9 Peluang pendapatan yang dibuka (hipotesis — perlu uji pasar)

| Peluang | Mekanisme | Catatan |
|---|---|---|
| **Tier Hi-Res berbayar** | Add-on atas Premium; cap 24/96 hanya untuk tier ini | Harga harus menutup biaya delivery (Bagian 4.3); uji willingness-to-pay audiophile |
| **Karaoke/Latihan** (stem) | Pembeda Premium, paket Studio untuk artis, B2B kafe | Butuh izin hak; mulai dari katalog yang artisnya opt-in |
| **Laporan QC Studio untuk artis** | LUFS/LRA/true peak/spektrum sebagai layanan gratis atau berbayar | Biaya marginal ≈ 0 setelah 4.1–4.2 |
| **Lencana "Studio Master Verified"** | Kepercayaan audiophile & label | Hanya bernilai jika deteksi akurat (false-positive rendah) |
| **Live bertiket + lossless** | Tiket premium, siaran 96 kHz | Egress murah relatif pendapatan |

---

## 5. Temuan kritis pada TDD (perlu direvisi sebelum dipakai sebagai spesifikasi)

1. **Stack tidak cocok**: TDD berbasis Go + Redis Streams; RAVE berbasis Node + Postgres outbox. Pertahankan Node sebagai orkestrator; pustaka berat jadi proses/ekstensi native.
2. **Watermark vs bit-perfect vs cache CDN** saling bertentangan (4.6).
3. **Tabel bitrate Tier 1**: "3.200–9.216 kbps" — 9.216 kbps adalah laju **PCM mentah** 24/192 stereo, bukan FLAC; FLAC 24/192 kira-kira separuhnya. Ukuran file (95–275 MB) mengikuti angka mentah itu.
4. **Utilisasi FPGA** 89/95/97% tidak realistis untuk *timing closure* (4.7).
5. **FPGA tidak memengaruhi latensi live** (4.7); target 1,18 dtk tercapai/terlewati karena paket 200 ms dan jitter buffer, bukan silikon.
6. **"CENC AES-128 = DRM"** menyesatkan; DRM sungguhan butuh layanan lisensi (4.4).
7. **Tidak ada model biaya/ROI, anggaran, tim, atau kriteria berhenti**; "4 server produksi" tanpa dasar kapasitas.
8. **Ambang fase** (150 ribu serentak) tidak dihubungkan ke MAU/pendapatan; pada skala itu CDN yang melayani, bukan origin.
9. **Klaim latensi sub-1,5 dtk di seluler** tanpa data uji lapangan.

---

## 6. Registri risiko

Skala: Probabilitas / Dampak = R(endah) · S(edang) · T(inggi).

| ID | Risiko | P | D | Mitigasi |
|---|---|:-:|:-:|---|
| R1 | **Biaya egress membengkak** (hi-res 24/96 default, tanpa CDN berkomit) → margin Premium negatif | T | T | Cap default 16/44,1; hi-res sebagai add-on berbayar; Opus; kontrak CDN berkomit; pantau GB/pengguna/bln & biaya delivery per pelanggan |
| R2 | **Deteksi upsampling false-positive** memukul artis sah | S | S | Ambang konservatif; "tandai & konfirmasi"; banding; jangan menolak otomatis |
| R3 | **Normalisasi memengaruhi dinamika/persepsi artis** (lagu pelan jadi lebih keras, atau sebaliknya) | R | S | ReplayGain non-destruktif; opsi pengguna "Normalisasi"; target setting |
| R4 | **Kompatibilitas codec** (Opus di MP4/Safari/iOS lama, perangkat tertentu) | S | S | Fallback AAC otomatis; matriks uji perangkat; tahap bertahap per persen pengguna |
| R5 | **Hak cipta/hak terkait untuk stem** (turunan) | T | T | Opt-in per lagu/artis, `stems_allowed` default mati, perjanjian lisensi, konsultasi legal; label AI |
| R6 | **Biaya & ketersediaan GPU** untuk stem | S | R | Batch/on-demand untuk lagu populer; sewa spot; antrean terpisah |
| R7 | **FPGA: talenta, jadwal, biaya, vendor lock-in**, timing closure tak tercapai | T | T | **Jangan mulai**; gerbang keputusan (Bagian 8); simpan hanya golden model software |
| R8 | **Watermark per-pengguna**: cache CDN hilang, melanggar klaim bit-perfect, risiko UU PDP, kemanjuran tak terbukti | T | T | Tunda; A/B watermark vendor untuk kasus sempit; kaji hukum PDP |
| R9 | **DRM**: kewajiban kontrak label vs biaya/kerumitan; kerentanan jika hanya "AES-128" | S | T | Tanyakan syarat label/distributor sebelum membangun; ADR baru; jangan menjanjikan DRM |
| R10 | **Beban transcoding/analisis** pada VPS kecil mengganggu layanan lain | S | S | `transcoding.max_concurrent_jobs`, `nice`, pekerja terpisah, batas memori (sudah ada `mem_limit`) |
| R11 | **Kegagalan live** (latensi/ingest/CDN) pada konser bertiket → refund & reputasi | S | T | SRT + cadangan RTMP, uji beban live, batas penonton, rencana kegagalan (kembali ke HLS stabil) |
| R12 | **Mismatch stack** (TDD Go vs RAVE Node) menyebabkan pekerjaan ganda | S | S | Revisi TDD ke Node + sidecar native; golden model satu bahasa |
| R13 | **Sertifikasi/lisensi**: kode ISRC/UPC, LMKN, kewajiban laporan penggunaan musik tetap berlaku untuk semua tier | R | S | Tidak berubah oleh audio pipeline; pastikan stem/hi-res masuk laporan LMKN |
| R14 | **Klaim pemasaran berlebihan** ("bit-perfect", "Studio Master", "24/192") sebelum terwujud | S | S | Selaraskan klaim dengan kemampuan (pelajaran GO-LIVE-AUDIT C1) |

---

## 7. Peta jalan bertahap

**Tahap 0 — dasar (1–3 minggu, risiko rendah, nilai langsung)**
1. Loudness: analisis `ebur128` saat transcode → `loudness_gain_db` (+ cadangan untuk lagu lama via job backfill); iklan ke target yang sama.
2. Quality gate: decode penuh/CRC/MD5, true peak, bit-depth efektif, brick-wall cutoff (pakai FFT `spectrum.ts`), simpan `quality_flags`; rendisi pada resolusi sebenarnya.
3. Ubah default `streaming.lossless_max_resolution` → `16_44`; instrumentasi **GB per pengguna per tier** (metrik egress) & dasbor biaya.
4. Hubungkan `transcoding.segment_seconds` / bersihkan setting yatim agar dokumentasi tidak menjanjikan yang tidak ada.

**Tahap 1 — efisiensi bandwidth (1–2 bulan)**
5. Uji Opus untuk tier `low/normal` dengan fallback AAC; uji MOS/ABX internal + matriks perangkat; rilis bertahap.
6. Kontrak CDN berkomit/ pengujian `--fetch-media` (uji beban dengan byte media) sebelum peluncuran publik.
7. Tier Hi-Res sebagai add-on (riset harga) bila ada permintaan.

**Tahap 2 — diferensiasi (3–6 bulan)**
8. Pilot stem: 50–200 lagu opt-in, worker GPU terpisah, `stems_allowed`, UI karaoke; ukur konversi & retensi.
9. Live: SRT ingest, LL-HLS software, uji latensi lapangan; tier lossless live.
10. VOD HLS/CMAF bila klien native butuh ABR/DRM.

**Tahap 3 — hanya bila gerbang terpenuhi:** evaluasi offload (kTLS/NIC) → baru FPGA.

### Gerbang keputusan FPGA/hardware (semua harus terpenuhi)
- Egress **origin** (setelah CDN) > ±40–60 Gbps berkelanjutan, atau biaya CPU/NIC melampaui USD ±X ribu/bln per Gbps yang terbukti terukur; **dan**
- kTLS/NIC komersial sudah dicoba dan tidak cukup; **dan**
- ada tim RTL/HLS internal atau mitra kontrak dengan jadwal & anggaran tertulis; **dan**
- pendapatan Premium kumulatif menutup capex + biaya tim dalam < 24 bulan (model ROI disetujui Finance).

### KPI yang dipantau
GB/pengguna/bln per tier; biaya delivery ÷ pendapatan Premium (target < 25%); rasio cache-hit CDN; TTFA p95; % lagu dengan `loudness_gain_db` terisi; % master ditandai upsampled & tingkat banding berhasil; *skip rate* sebelum/sesudah normalisasi; waktu transcode p95; konversi stem → Premium.

---

## 8. Keputusan yang dibutuhkan dari pemilik

1. **Default lossless**: setujui `16_44` sebagai default dan hi-res 24/96 sebagai tier/add-on berbayar? (keputusan produk & harga)
2. **Target loudness**: −14 LUFS (sesuai TDD & pengaturan) atau −16?
3. **Stem**: izinkan pilot dengan opt-in artis? Siapa penasihat hukum hak cipta?
4. **DRM**: apakah label/distributor mensyaratkan DRM sungguhan? (menentukan Tahap 2 #10)
5. **Target latensi live**: <2 dtk (WebRTC/LL) atau cukup ≤5 dtk (LL-HLS)?
6. **FPGA**: setuju menunda dan menerapkan gerbang keputusan Bagian 7?
7. **Penyedia CDN & harga**: sumber angka riil menggantikan asumsi model (USD/GB, komit).

---

## Lampiran A — Asumsi & perhitungan

- Egress rata-rata Gbps = `PB × 1e15 × 8 / (30 × 86.400) / 1e9` → 1,03 PB ≈ 3,2 Gbps.
- Resampler 10.000 stream: `10.000 × 44.100 × 2 kanal × 128 tap = 1,129 × 10^11 MAC/s`.
- Ukuran file 4 menit: `kbps × 240 / 8 / 1000 MB` → AAC 64 = 1,9 MB; AAC 160 = 4,8 MB; AAC 320 = 9,6 MB; FLAC 16/44,1 ≈ 27 MB; FLAC 24/96 ≈ 90 MB (angka FLAC adalah perkiraan rata-rata; aktual bergantung konten).
- Storage per lagu: master rata-rata ±44 MB (campuran 80% 16/44 dan 20% 24/96) + AAC 64/160/320 ≈ 60 MB.
- Margin Premium: `49.900 / 1,11 × (1 − 0,65) ≈ Rp 15.734`.
- Live: `penonton × GB/jam × jam`.

## Lampiran B — Sumber kode yang diperiksa

`services/catalog/src/audio.ts` (transcodeJob, ffmpeg, rendisi) · `packages/domain/src/audio.ts` (tier, kebijakan kualitas, label) · `packages/domain/src/spectrum.ts` ·
`packages/domain/src/settings.ts` (`transcoding.*`, `streaming.*`, `live.*`, harga langganan, royalti) · `services/playback/src/sessions.ts` · `services/live/src/media.ts` ·
`apps/web/src/lib/audioFx.ts` · `docs/adr/0004-unduhan-offline.md` · `docs/OPERATIONS.md` §4 (uji beban) · `docs/GO-LIVE-VPS.md` · `docs/GO-LIVE-AUDIT.md` (C1).
