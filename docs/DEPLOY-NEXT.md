# Status deploy & cek pasca-deploy

Status per 2026-11-23. Riwayat versi lengkap ada di [CHANGELOG.md](../CHANGELOG.md); prosedur harian di
[OPERATIONS.md](OPERATIONS.md).

| Server | Versi berjalan | Catatan |
|---|---|---|
| **`rave.danantrex.my.id`** (VPS; dipakai aplikasi desktop & mobile) | **v0.5.0** + perbaikan nginx `81f552b` (sejak 2026-11-21) | dideploy dengan `sudo rave-deploy deploy <ref>`; semua fitur v0.4.x–v0.5.0 aktif |
| prod-local (`127.0.0.1:8088`) | v0.5.0 + perbaikan share (dideploy 2026-11-22) | rollback: image `0.4.2-pre-share-20261122`, dump `storage/predeploy/rave-prod-pre-share-20261122.sql.gz` |

Perubahan di `main` setelah v0.5.0 (berkas `downloads/` baru, admin, notifikasi, offline/playback) belum dirilis sebagai
versi baru; deploy berikutnya mengikuti proses rilis di [VERSIONING.md](VERSIONING.md).

## Catatan deploy VPS (dipelajari dari v0.5.0)

- Deploy lewat `rave-deploy` di VPS (bukan `prod:build` manual): `sudo rave-deploy deploy <ref>`, lalu `rave-deploy status`.
- Folder `downloads/` (installer Windows + APK) ikut repo dan disajikan di `/downloads/` lewat bind mount
  `./downloads:/srv/downloads:ro` di service `web` — pastikan mount ada setelah `git pull`.
- Lokasi nginx regex berkurung kurawal wajib dikutip (`location ~ "^/s/t/…{36}$"`); validasi dengan `nginx -t` bila
  mengubah template.
- Link `/s/t/<id>` tidak boleh merusak koneksi keepalive upstream: request `/v1` setelah `/s/t/` pernah mendapat 400
  (diperbaiki `81f552b`; regresinya dijaga `prod:smoke` sejak issue #6).
- Cache varian gambar (`<UPLOAD_DIR>/variants`) aman dihapus; dibuat ulang otomatis.

## Cek setelah deploy

`prod:smoke` (issue #6) kini memeriksa fitur v0.5.0 secara otomatis, setelah `/v1/version`, `/v1/status` dan web:

| Cek | Lolos bila |
| --- | --- |
| ID lagu tayang | diambil dari `/v1/catalog/home` → rilis → lagu pertama; katalog kosong → **WARN** (cek share dilewati) |
| `/s/t/<id>` → `og.jpg` → `/v1/version` dalam **satu** pemanggilan curl (`--next`) | `/s/t` 200 HTML ber-`og:image`; dua request `/v1` berikutnya 200 (`image/jpeg`, `application/json`) dengan `num_connects=0` (koneksi dipakai ulang). 400 di sini = regresi keepalive `81f552b` |
| Varian sampul `/v1/catalog/media/<cover>?w=320` | `200 image/webp` (tanpa sampul upload di beranda → **WARN**) |
| `/downloads/manifest.json` | 200 + JSON valid (gagal → cek bind mount `./downloads:/srv/downloads:ro`) |

Dari mesin dev ke domain publik (lewat Cloudflare): `SMOKE_URL=https://rave.danantrex.my.id scripts/prod.sh smoke`.
Apakah `rave-deploy` (di luar repo) memanggil `scripts/prod.sh smoke` setelah deploy ditentukan admin VPS; bila
belum, jalankan smoke di atas secara manual setelah `rave-deploy deploy`.

Cek manual tambahan yang belum diotomasi (`jq` opsional):

```bash
H=https://rave.danantrex.my.id
T=<id lagu tayang>
curl -s  $H/v1/catalog/tracks/$T/share | jq .platforms        # 3 platform + url intent X/Facebook
curl -s  $H/downloads/manifest.json | jq '.desktop.version, .android.version'   # versi installer sesuai rilis
```

## Belum terverifikasi di server

- Midtrans `deny` → order/booking tetap PENDING dan bisa dibayar ulang (butuh kunci sandbox): issue #3.
