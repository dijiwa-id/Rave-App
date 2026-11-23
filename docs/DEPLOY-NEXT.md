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
  (diperbaiki `81f552b`; regresinya akan dijaga `prod:smoke`, issue #6).
- Cache varian gambar (`<UPLOAD_DIR>/variants`) aman dihapus; dibuat ulang otomatis.

## Cek setelah deploy (manual, sampai masuk `prod:smoke` — issue #6)

```bash
H=https://rave.danantrex.my.id
T=<id lagu tayang>
curl -s  $H/v1/catalog/tracks/$T/share | jq .platforms        # 3 platform + url intent X/Facebook
curl -s  $H/s/t/$T | grep og:image                            # kartu pratinjau
curl -sI $H/v1/catalog/share/t/$T/og.jpg | grep -i content-type  # image/jpeg
curl -sI "$H/v1/catalog/media/<cover>.jpg?w=320" | grep -i content-type   # image/webp
curl -s  $H/downloads/manifest.json | jq '.desktop.version, .android.version'
```

## Belum terverifikasi di server

- Midtrans `deny` → order/booking tetap PENDING dan bisa dibayar ulang (butuh kunci sandbox): issue #3.
