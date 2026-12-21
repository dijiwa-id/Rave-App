# ADR-0008: Feed aktivitas — agregator di service platform, sumber lewat `/internal/feed`

- Status: Diterima — 2026-12-21
- Konteks: tab bawah mobile "Premium" diganti **Feed** (keputusan pemilik 12-21): aktivitas terbaru RAVE — playlist publik buatan
  pengguna, event, live, podcast, berita — difilter per kategori. Data tersebar di 5 service (library, ticketing, live, catalog,
  platform). Klien tidak boleh memanggil 5 endpoint lalu menggabung sendiri (6 round-trip di jaringan seluler, kontrak waktu/urut
  berbeda-beda, tak ada kursor gabungan), dan tidak ada daftar "playlist publik terbaru".

## Keputusan

### Lokasi: service `platform` (bukan gateway, bukan view lintas schema)
- **Gateway tetap proxy tipis** (verifikasi JWT, rate limit, routing; tidak menyimpan logika domain/DB). Agregasi di sana melanggar pola ADR-0001.
- **Tidak ada akses schema service lain.** Tiap sumber menyediakan `GET /internal/feed` (token service) yang mengembalikan item
  sudah berbentuk seragam; pemilik data tetap pemilik aturan "apa yang publik" (event PUBLISHED, siaran PUBLIC, dst.).
- **Platform** dipilih karena sudah memiliki berita (sumber lokal), sudah mengagregasi lintas service (`insights`, timeout 3 dtk,
  hasil sebagian), dan beban baca publiknya ringan. Alternatif "feed di library" ditolak: library bukan pemilik konten event/live/berita.
- Sinkron + cache dipilih alih-alih proyeksi via event bus: volume kecil, data harus selalu mengikuti status terkini (event batal,
  akun dibekukan, playlist jadi privat) — proyeksi akan butuh penarikan-kembali setiap kasus itu. Biaya: ≤ 5 query ringan per halaman,
  dibatasi cache 30 dtk + single-flight (permintaan identik berbagi satu perhitungan).

### Kontrak & kursor
- Item seragam `{id, kind, occurred_at, title, subtitle, image_url, actor?, target, meta}`; `occurred_at` string µs dari Postgres
  (`to_char … US`) agar keyset tidak kehilangan presisi (JS `Date` hanya ms → duplikat/lompatan pada waktu kembar).
- Keyset `(occurred_at, id) <` per **jenis**; `cursor` = JSON `{v:1,k:{kind:[ts,id]}}` base64url (divalidasi ketat: format ts/uuid, ≤ 1,5 KB).
  Kursor per jenis (bukan satu kursor global) memungkinkan strategi adil tanpa kehilangan item.

### Kategori `all` — campuran adil
Urut waktu menurun, tetapi satu jenis ≤ `ceil(limit × 40%)` per halaman selama jenis lain masih punya item; bila halaman belum penuh
batas dilonggarkan. Item yang tak terpakai tidak memajukan kursornya → muncul di halaman berikutnya. Tanpa kuota minimum (jenis
jarang seperti berita hanya muncul bila memang baru). Live yang sedang mengudara disematkan (maks. 3) di halaman pertama `all`/`live`
(dihitung dalam `limit`; tidak ikut keyset). Sumber gagal → `degraded` (jenis itu dilewati, kursornya tidak maju, respons tidak di-cache);
kategori tunggal gagal → galat 502/504.

### Akses publik + cache
Konten yang ditampilkan sudah publik di endpoint masing-masing, tanpa personalisasi → **tamu boleh** (landing/pratinjau app sebelum login).
Respons sama untuk semua peminta sehingga aman di-cache bersama: memori platform (maks. 200 kunci, TTL `feed.cache_seconds` default 30)
+ `cache-control: public, max-age≤30` + `vary: accept-language`. Rate limit umum gateway berlaku. Tidak pernah `cache` bila `degraded`.

### Privasi & kelayakan playlist pengguna
Hanya `visibility = PUBLIC`, bukan editorial, ≥ 1 lagu. Pemilik harus **aktif menurut iam** (`deleted_at IS NULL AND suspended_at IS NULL`;
akun dihapus/UU PDP sudah dianonimkan) lewat `POST /internal/users/public-profiles` yang hanya mengembalikan `{id, name, avatar_url}`;
nama diambil dari iam saat ini (bukan salinan `playlists.owner_name`). Tidak ada email/telepon/username/bio/kota. Belum ada setelan
privasi pengguna "sembunyikan dari feed" — playlist PUBLIC memang sudah dapat dilihat siapa pun; opt-out khusus feed adalah keputusan produk (lihat laporan).
`occurred_at` playlist = `created_at` (stabil; tidak berubah saat diedit).

### Konfigurasi & indeks
`feed.cache_seconds` dan `feed.live_recent_days` di Pengaturan Platform; modul `modules.ticketing|live|podcasts` dihormati.
Indeks parsial keyset per sumber (library `006`, ticketing `013`, live `007`, catalog `029`) agar query terbaru-dulu tidak memindai tabel.

## Konsekuensi / batas
- Pemindaian playlist menyaring akun nonaktif dalam ≤ 6 putaran × 100 baris; rentetan > 600 playlist publik dari akun nonaktif berturut-turut
  dapat menghasilkan halaman playlist lebih pendek (tidak salah, hanya sedikit).
- "Pembaruan event" (event berubah) belum ada: event hanya muncul saat diterbitkan (tidak ada `updated_at` bermakna di skema).
