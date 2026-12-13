# ADR-0005: Ruang tunggu (waiting room) penjualan tiket — antrean di Postgres, bukan Redis/token

- Status: Diterima — 2026-12-14 (#36 tahap B)
- Konteks: Tahap A (#36) memangkas biaya satu order (reservasi `UPDATE` bersyarat, tanpa kunci kategori selama validasi), tetapi
  konser besar tetap membuat ribuan pembeli menyerbu `POST /v1/ticketing/orders` dalam detik yang sama: kolam koneksi DB penuh,
  finance/payment gateway kebanjiran, dan yang kalah mendapat 409 berulang. Perlu cara mengatur *kapan* pembeli boleh memulai
  checkout, tanpa menyentuh jalur uang.

## Keputusan

### Aturan aktif
Satu fungsi murni, `waitingRoomActive(mode, totalQuota, settings)`:
- Saklar global `ticketing.waiting_room_enabled` **mati (bawaan) = tidak ada antrean sama sekali** — termasuk event bermode `on`.
  Saklar ini juga *kill switch*: mematikannya seketika membuka gerbang untuk semua event (status quo sebelum fitur ini).
- Saklar hidup: mode event `on` → aktif; `off` → tidak; `auto` → aktif bila **jumlah seluruh kuota** event >= `ticketing.waiting_room_quota_threshold` (1000).
- Mode per event (`events.waiting_room`: auto|on|off) hanya bisa diubah Super Admin atau Operasional (`PATCH /v1/admin/ticketing/events/:id/waiting-room`,
  tercatat di audit log: siapa, dari→ke, catatan).

### Gerbang
`POST /v1/ticketing/orders`: setelah cek replay Idempotency-Key, sebelum fase 1, **satu query terindeks** (event + sum kuota +
baris antrean akun; dilewati sama sekali bila saklar mati). Aktif dan akun belum punya izin yang berlaku → `409 problem+json`
`{ code: 'WAITING_ROOM', queue_url, detail (id/en) }`. Yang selalu lolos: replay key yang sama (respons tersimpan) dan order lanjutan
(RESERVED yang sudah ada) — kegagalan jaringan klien di tengah checkout tidak boleh menghukum pembeli ke belakang antrean. Order
gratis ikut gerbang. Gerbang tidak mengubah kuota, order, invoice, atau ledger; webhook pembayaran/refund tidak melewatinya.

### Antrean & urutan
- `POST .../events/:id/queue` idempoten per akun (PK `(event_id, user_id)`; `ON CONFLICT` tidak mengubah baris yang masih berlaku).
  Akun ditangguhkan ditolak (#16). Entri yang izinnya kedaluwarsa mengantre ulang di belakang (rank baru).
- `rank` (double): bergabung **sebelum penjualan dibuka** → `random() - 1` ∈ [-1,0) (urutan teracak; bergabung pertama tidak
  untung); sesudah dibuka → epoch detik saat bergabung (FIFO). Karena rank acak selalu < rank waktu, semua yang bergabung sebelum
  buka mendahului yang sesudahnya. Mengacak saat bergabung ekuivalen dengan mengacak saat buka, tanpa pekerjaan massal di detik
  pembukaan. "Dibuka" = kategori mana pun sudah `sale_starts_at <= now()` (atau tanpa jadwal).
- Posisi dihitung dari indeks parsial `(event_id, rank, user_id) WHERE admitted_at IS NULL`: **persis sampai 1.000**
  (`count` berbatas `LIMIT 1000` → biaya per poll kecil), di atasnya estimasi dari 100 kuantil rank dibulatkan ke ratusan.
  Kuantil dihitung **oleh job admit** (`refreshEstimate`, tiap tick, hanya bila antrean > 1.000, dikunci `SKIP LOCKED`) dan disimpan di
  `waiting_rooms (queue_total, queue_bounds)`; poll hanya membaca satu baris PK. Dipilih daripada cache memori + single-flight karena
  semua replika konsisten dan tidak ada stampede saat cache habis. Sebelum job pertama menghitung: batas bawah (1.001, dibulatkan).
  `retry_after_s` 5–30 dtk menyebar polling (lebih jauh → lebih jarang; ≥ 15 dtk bila posisi > 5.000).
- Event bukan `PUBLISHED` → 404 (sama dengan GET event publik); event yang sudah dimulai: join 422, status `inactive`.
- Retensi: job `waiting-room-purge` (tiap jam) menghapus entri kedaluwarsa > 1 hari dan entri/baris ruang milik event usai atau
  dibatalkan > 1 hari.

### Job `waiting-room-admit` (tiap 5 dtk)
Per event, satu transaksi: `SELECT … FROM waiting_rooms … FOR UPDATE SKIP LOCKED` (replika/putaran bersamaan tidak membagi dua).
Jumlah izin = `min(floor(admit_per_minute × detik_terlewat / 60), sisa_kuota − izin_aktif_yang_belum_membeli)` (300/mnt → 25 per 5 dtk); detik terlewat dibatasi 10 dtk (tick
terlambat tidak menyemburkan), sisa pecahan dibawa lewat `waiting_rooms.updated_at` (tanpa drift). Yang dipilih = rank terkecil
yang belum diizinkan; `admitted_at = now()`, `expires_at = now() + admission_minutes`. Tidak mengizinkan bila: saklar mati / event tak
aktif / penjualan belum dibuka (agar pengacakan pra-buka bermakna) / kuota habis (`sold + reserved >= quota` di semua kategori →
status `sold_out`). Jam di-reset pada kondisi-kondisi itu agar tidak ada "utang" yang meledak saat dibuka.

### Mengapa Postgres, bukan alternatifnya
| Opsi | Alasan ditolak |
|---|---|
| In-memory per proses | Hilang saat restart/deploy di tengah penjualan; tiap replika punya antrean sendiri → urutan & laju tidak konsisten. |
| Redis (sorted set) | Infrastruktur baru di VPS 2 GB (satu titik gagal baru, backup, monitoring) untuk beban ≤ ratusan ribu baris; Postgres sudah menjadi sumber kebenaran, transaksional, dan diaudit. Bila beban naik 10×, rank + `FOR UPDATE SKIP LOCKED` bisa dipindah ke Redis tanpa mengubah kontrak API. |
| Token/JWT izin masuk (stateless) | Tidak bisa dicabut/dibatasi laju per menit tanpa penyimpanan; menambah rahasia penandatangan baru; urutan tetap butuh antrean tersimpan. |
| Menolak dengan 429 / retry klien | Tanpa urutan adil: yang beruntung/bot yang agresif menang; beban DB tetap sama. |

Biaya: tiap poll = 1–2 query terindeks (rate limit umum 600/mnt per akun; `retry_after_s` ≥ 5 dtk → ≤ 12/mnt per pembeli);
join = 2 INSERT. Gerbang order = 1 SELECT.

## Konsekuensi & risiko uang
- Tidak ada perubahan ledger/escrow/invoice. Gerbang di depan fase 1; kuota tetap dijaga `UPDATE` bersyarat. Tes lonjakan
  membuktikan 200 pembeli terizin berebut 40 kuota → tepat 40 order, `sold = 40`.
- Admit tidak mencadangkan kuota: pembeli terizin tetap bisa kalah dari yang lain (409 kuota) — laju admit dipilih mengimbangi kapasitas, bukan menjamin tiket.
- Izin kedaluwarsa tidak membatalkan order yang sudah ada (RESERVED/PAID tetap berjalan); hanya order *baru* yang butuh izin.
- Saklar dev: tidak ada saklar khusus-dev baru; semua lewat pengaturan Super Admin dan berlaku seketika lewat `LISTEN rave_settings`.
- Retensi: baris antrean ikut terhapus bersama event (`ON DELETE CASCADE`); pembersihan antrean event lama belum otomatis (ukuran kecil: satu baris/pembeli/event).
