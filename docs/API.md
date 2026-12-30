# RAVE API Contract v1

> Acuan bersama backend ↔ frontend. Sumber: BRD/TDD v2.0 §11.2. Semua lewat **API Gateway** `http://localhost:8080` (browser memakai proxy Vite `/v1`).
> Perubahan kontrak = ubah dokumen ini dulu.

## Konvensi
- JSON, **snake_case**, versi di path `/v1`. Waktu ISO-8601 UTC. Tanggal acara `YYYY-MM-DD`.
- Uang: **integer Rupiah** (`fee`, `amount`, `price` …). Tidak pernah float.
- List: `{ "data": [...], "next_cursor": string|null }`, query `?cursor=&limit=` (default 20, maks 100).
- Error: RFC 9457 `application/problem+json` → `{ type, title, status, detail?, errors?: [{path,message}] }`.
- Auth: `Authorization: Bearer <access_token>` (JWT 15 menit). Refresh dengan `POST /v1/auth/token` grant `refresh_token` (rotasi; token lama tidak berlaku).
- **`Idempotency-Key` wajib** pada POST yang membuat transaksi: inquiry, offer, sign, order tiket, payout, simulate-pay. Respons ulang memuat header `Idempotent-Replayed: true`.
- Klaim JWT: `sub, email, name, roles[] (fan|artist|manager|label|promotor|creator|admin), orgs[] {id,type,role,artist_id?}, city, kyc, premium`.

## Peta service & prefix (gateway routing)

| Prefix | Service | Port | Schema |
|---|---|---|---|
| `/v1/auth`, `/v1/me`, `/v1/orgs`, `/v1/waitlist`, `/v1/admin/iam`, `/v1/premium/trial`, `/v1/premium/student`, `/v1/premium/duo`, `/v1/admin/premium/student-verifications` | iam | 4001 | `iam` |
| `/v1/catalog`, `/v1/studio`, `/v1/admin/qc` | catalog | 4002 | `catalog` |
| `/v1/library` | library | 4003 | `library` |
| `/v1/playback`, `/v1/events/play`, `/v1/events/offline-plays`, `/v1/analytics`, `/v1/offline` | playback | 4004 | `playback` |
| `/v1/booking`, `/v1/admin/disputes` | booking | 4005 | `booking` |
| `/v1/finance`, `/v1/webhooks/pg`, `/v1/admin/finance`, `/v1/pro`, `/v1/premium` (selain di atas), `/v1/admin/premium`, `/v1/admin/reports/premium` | finance | 4006 | `finance` |
| `/v1/ticketing` | ticketing | 4007 | `ticketing` |
| `/v1/notifications`, `/v1/webhooks/whatsapp` | notification | 4008 | `notify` |
| `/v1/platform`, `/v1/admin/platform`, `/v1/feed` | platform | 4009 | `platform` |
| `/v1/live`, `/v1/admin/live` | live | 4010 | `live` |
| `/v1/ads`, `/v1/admin/ads` | ads | 4011 | `ads` |

Gateway sendiri melayani `GET /v1/status` → `{ ok, services: { service, ok, ms }[] }` (cek `/readyz` semua upstream, cache 5 dtk).

Modul yang dimatikan Super Admin (`modules.booking|ticketing|waitlist|live|podcasts`) → semua metode ke prefix modul (`/v1/booking`, `/v1/ticketing`, `/v1/waitlist`, `/v1/live`, `/v1/catalog/shows`, `/v1/catalog/episodes`) dijawab `503` `type: …/module-disabled` untuk non-admin.

Endpoint internal antar-service memakai prefix `/internal/...` (TIDAK diekspos gateway; wajib token role `service` **dan** header `x-internal-secret` = `INTERNAL_SERVICE_SECRET`).

---

## 1. IAM (REQ-IAM-01..06, REQ-WEB-02)

| Method & Path | Auth | Body / Query | Respons |
|---|---|---|---|
| `POST /v1/auth/otp` | – | `{ channel: "email"\|"whatsapp", destination }` | `{ sent: true, expires_in: 300, dev_code?: "123456" }` (`dev_code` hanya NODE_ENV≠production) |
| `POST /v1/auth/token` | – | `{ grant_type:"otp", destination, code, accept_terms_version?, client?: "web\|desktop\|mobile" (bawaan web; membentuk channel bukti `<client>:otp`) }` (akun baru + `legal.terms_version` terisi: `accept_terms_version` wajib sama dengan versi aktif, bila tidak `400 { code:"TERMS_REQUIRED", terms_version }`; kode OTP tidak hangus — klien menampilkan centang lalu mengirim ulang kode yang sama — tetapi satu percobaan `OTP_MAX_ATTEMPTS` terpakai; akun lama tidak dikenai cek ini, kecuali login PERTAMA akun bayangan undangan org yang belum punya persetujuan),  `{ grant_type:"refresh_token", refresh_token }`, atau `{ grant_type:"oauth_code", code }` (kode sekali pakai 60 dtk dari callback login sosial) | `TokenResponse` |
| `GET /.well-known/jwks.json` | – | | `{ keys: [{ kty:"RSA", n, e, kid, alg:"RS256", use:"sig" }] }` — kunci publik penandatangan token akses (aktif + jendela rotasi). `Cache-Control: public, max-age=300`. Token akses `alg` = `HS256` (bawaan, tanpa `kid`) atau `RS256` (header `kid` ∈ JWKS), mengikuti `JWT_SIGN_ALG` di IAM; verifikasi menerima keduanya dan menolak alg lain (`none`, dll). Klien tidak perlu memverifikasi token — cukup memperlakukannya opak & refresh saat 401 |
| `POST /v1/auth/logout` | – | `{ refresh_token }` | `{ ok: true }` |
| `GET /v1/auth/oauth/providers` | – | | `{ providers: ("google"\|"facebook"\|"apple"\|"dev")[] }` — provider berkredensial lengkap (Super Admin → Integrasi → Login sosial, cadangan env); `dev` = simulasi, hanya NODE_ENV≠production |
| `POST /v1/auth/oauth/:provider/start` | – | `{ accept_terms_version?, next?, intent? }` (JSON) | `200 { url }` — URL otorisasi provider; respons menetapkan cookie pengikat `rave_oauth`; web lalu `location.assign(url)`. Versi S&K disimpan di sesi OAuth (channel bukti `web:oauth:<provider>`). 404 bila provider nonaktif; 409 bila host ≠ `PUBLIC_WEB_URL`. Rate limit kelas OTP |
| `GET /v1/auth/oauth/:provider/start` | – | `?next=/path&intent=fan\|artist\|promotor`. `accept_terms_version` di query **diabaikan** (tautan tak boleh menyetujui S&K atas nama orang lain; web memakai `POST` di bawah) | `302` ke provider; set cookie `rave_oauth` (pengikat browser, 10 mnt). Rate limit kelas OTP |
| `GET\|POST /v1/auth/oauth/:provider/callback` | – | `code`, `state` (POST form untuk Apple) | `302` ke `<PUBLIC_WEB_URL>/login?oauth_code=…&next=…&intent=…` atau `?oauth_error=<pesan>`. Akun ditautkan lewat email terverifikasi; tanpa itu dibuat akun baru. **S&K (#115):** bila akun baru akan dibuat, `legal.terms_version` terisi, dan `accept_terms_version` dari `start` ≠ versi aktif → akun TIDAK dibuat, redirect `?oauth_error=TERMS_REQUIRED`. Akun yang sudah ada tidak terpengaruh (setuju ulang via `/v1/me`). Persetujuan tercatat di `consent_events` dengan `channel` `<web\|desktop\|mobile>:oauth:<provider>` + `ip` & `user_agent` (dipangkas ±300). **Login pertama akun yang belum pernah login & belum punya persetujuan (mis. akun bayangan undangan org) diperlakukan sebagai pendaftaran** (wajib versi cocok). |
| `POST /v1/auth/oauth/:provider/app` | – | `{ client: "desktop"\|"mobile", accept_terms_version? }` (versi disimpan di sesi aplikasi; dipakai saat callback) | `{ start_path, poll_token, user_code, expires_in: 600, interval: 2 }` — aplikasi membuka `<server>` + `start_path` di browser sistem (halaman konfirmasi menampilkan `user_code`). Rate limit kelas OTP |
| `POST /v1/auth/oauth/poll` | – | `{ poll_token }` | `200 TokenResponse` (sekali) · `428 authorization_pending` · `400` gagal (detail; untuk S&K: `{ code:"TERMS_REQUIRED", terms_version:"<versi aktif>" }`, akun tidak dibuat) · `410` kedaluwarsa/sudah diambil |
| `GET /v1/me` | ✓ | | `Me` |
| `PATCH /v1/me` | ✓ | `{ display_name?, avatar_url?, city? }` | `Me` |
| `POST /v1/me/onboarding` | ✓ | `{ city, genres: string[], artist_ids: string[] (min 3) }` | `Me` |
| `DELETE /v1/me` | ✓ | | `{ deleted: true }` (hak subjek data) |
| `GET /v1/me/consents` / `PUT /v1/me/consents` | ✓ | `{ purpose: "marketing"\|"personalization"\|"ads"\|"aggregate_sharing", granted: bool }` | `{ data: Consent[] }` |
| `POST /v1/me/terms/accept` | ✓ | `{ version }` — harus sama dengan `legal.terms_version` aktif | `{ recorded, terms_version, terms_accepted_version, terms_reaccept_required }`. Mencatat peristiwa consent `terms` (append-only; `ip`/`user_agent` kosong untuk jalur ini); idempoten (versi yang sama tidak dicatat ganda). 400 bila versi tidak sama / S&K belum diwajibkan. Audit `terms.accept`. Web hanya menampilkan banner pemberitahuan saat `terms_reaccept_required` (tanpa wajib setuju; ditutup via localStorage), endpoint tetap ada untuk klien lain. |
| `GET /v1/me/verification` | ✓ | — | `{ status, verified_at, checklist: Record<VerifyKey, boolean>, required: VerifyKey[], complete, request }` — `required` = kunci checklist yang wajib; `complete` hanya menghitung kunci wajib. `phone` (WhatsApp terverifikasi) wajib hanya bila pengaturan `kyc.require_phone` = true (bawaan **false**); bila false tetap tampil di `checklist` dan bisa diverifikasi lewat `/v1/me/contact/*`. `POST /v1/me/verification` (400 bila ada kunci wajib belum terpenuhi) dan keputusan admin `POST /v1/admin/iam/verifications/:id/decision` (409 bila data wajib kini tidak lengkap) memakai daftar wajib yang sama. Aditif: klien lama yang mengabaikan `required` tetap jalan |
| `GET /v1/me/consents/history?limit=` | ✓ | — | `{ data: [{ id, purpose, policy_version, granted, channel, created_at }] }` — riwayat append-only (terbaru dulu, maks 500); hanya perubahan nyata yang dicatat |
| `GET /v1/me/export` | ✓ | — | Berkas JSON data pribadi (UU PDP): `{ exported_at, policy_version, user_id, unavailable_services[], sections }`. IAM menghimpun `profile`, `login_identities`, `organization_memberships`, `devices`, `kyc_submissions`, `verification_requests`, `consents`, `consent_history`, `account_activity` + bagian `library.*`, `playback.*`, `notification.*`, `finance.*`, `ticketing.*` dari `GET /internal/users/:id/export` tiap service (maks 20.000 baris/bagian, `truncated` bila terpotong). Rahasia (kunci QR/TOTP/lisensi offline, hash, NIK terenkripsi) tidak ikut. 429 bila diminta lagi < 5 menit (aksi `user.export` di audit log). Service yang tak merespons dicantumkan di `unavailable_services`. |
| `POST /v1/me/kyc` | ✓ | `{ level:"INDIVIDUAL"\|"BUSINESS", full_name, id_number, org_id?, business_name?, nib? }` | `KycSubmission` (status PENDING) |
| `GET /v1/me/kyc` | ✓ | | `KycSubmission \| null` |
| `POST /v1/orgs` | ✓ | `{ type: "ARTIST"\|"MANAGEMENT"\|"LABEL"\|"PROMOTOR"\|"VENUE"\|"CREATOR", name, city?, genres? }` (daftar = `ORG_TYPES` di `@rave/domain`; CREATOR = Podcaster) → ARTIST juga membuat profil artis (event `iam.org.created` → catalog) | `Org` (+ `artist_id` untuk ARTIST). **Klien wajib refresh token** agar `orgs` di JWT terbarui |
| `GET /v1/me/devices` | ✓ | | `{ data: Device[], limit, active }` — perangkat unduhan offline aktif (§12) |
| `POST /v1/me/devices` | ✓ | `{ platform: "desktop"\|"android"\|"ios"\|"web", name (1–80), public_key, app_version? }` | `201 Device` baru · `200 Device` kunci sama sudah terdaftar (upsert) · `403 offline_disabled` / `rollout_not_included` / `premium_required` / `tier_not_allowed` / `account_suspended` (hak unduhan sama dengan penerbitan lisensi) · `403 device_revoked` `{ retry_after_s }` kunci ini baru dicabut (< `download.device_reregister_block_days`) · `409 device_limit` `{ limit, devices: Device[] }` · `422 invalid_public_key` · `429 device_rate_limited` `{ retry_after_s }` > `download.devices_per_day` pendaftaran baru / 24 jam (§12) |
| `DELETE /v1/me/devices/:id` | ✓ pemilik | | `Device` (dengan `revoked_at`; idempoten) — milik orang lain `404`. Semua lisensi offline perangkat dicabut |
| `GET /v1/orgs/:id` | anggota / izin `users.view` | | `Org & { members: Member[] }` |
| `POST /v1/orgs/:id/members` | OWNER/ADMIN | `{ email, role: "ADMIN"\|"FINANCE"\|"MEMBER"\|"VIEWER" }` | `Member` |
| `POST /v1/orgs/:id/manage-artist` | MANAGEMENT OWNER | `{ artist_org_id }` | relasi manajemen↔artis |
| `POST /v1/waitlist` | – | `{ email, name?, segment:"fan"\|"artist"\|"management"\|"label"\|"promotor", city?, consent_marketing: bool, referral_code? }` | `{ position, referral_code }` |
| `GET /v1/admin/iam/kyc?status=PENDING` | admin | | `{ data: KycSubmission[] }` |
| `POST /v1/admin/iam/kyc/:id/decision` | admin | `{ approve: bool, reason? }` | `KycSubmission` |
| `GET /v1/admin/iam/users?q=` | admin | | `{ data: Me[] }` |
| `GET /v1/admin/iam/audit-logs` | admin | | `{ data: AuditLog[] }` |
| `DELETE /v1/orgs/:id/members/:userId` | OWNER/ADMIN org (anggota boleh keluar sendiri) | | `{ removed: true }` — `403` OWNER tak bisa dihapus / ADMIN hanya oleh OWNER; `404` bukan anggota. Refresh token anggota dicabut; event `iam.org.member_removed` |
| `GET /v1/admin/iam/audit-logs/all?service=&entity=&cursor=&limit=` | admin (`audit.view`) | | `{ data: (AuditLog & { service, actor_email, ip })[], next_cursor, unavailable: string[] }` — audit gabungan semua service (uang, kontrak, tiket, live, pengaturan, …), terbaru dulu; `cursor` = `created_at` entri terakhir; service yang tak terjangkau dilaporkan di `unavailable` |
| `GET /internal/audit-logs?limit=&before=&entity=` | service token | | `{ service, data: AuditLog[] }` — dipakai viewer lintas service (setiap service) |

**Aksi berbayar fan tidak digerbang S&K umum (#115 D, keputusan 2026-12-20).** Order tiket, checkout Premium/Pro, dan pembayaran invoice non-booking tidak lagi menolak `403 TERMS_NOT_ACCEPTED`; pengguna lama cukup diberi pemberitahuan versi baru (`terms_reaccept_required` di `/v1/me`). Endpoint internal iam `GET /internal/users/:id/terms` tetap ada (klien lama); helper `requireTermsAccepted` dihapus dari service-kit. Riwayat `consent_events` tetap append-only (migrasi iam 022).

**S&K Escrow & Layanan Kontrak Artis–Promotor (#115 D).** Setting publik `legal.escrow_terms_version` (kosong = gerbang tidak aktif, perilaku lama, tanpa catatan apa pun). Bila terisi, body setiap aksi artis–promotor di bawah wajib membawa `accept_escrow_terms_version` yang **persis sama** dengan versi aktif; selain itu **422** problem+json `{ code: "ESCROW_TERMS_REQUIRED", escrow_terms_version, detail }` — tanpa efek samping (uang, status, tanda tangan, event). Persetujuan dicatat per transaksi di `audit_logs` (append-only; `action:"escrow_terms.accept"`, `entity`/`entity_id`, `actor_id`, `ip`, `data:{version, action, role, user_agent, …}`) pada transaksi DB yang sama dengan aksinya (checkout: sebelum panggilan HTTP ke penyedia, tanpa lock). Naskah draf: `docs/legal/KETENTUAN-ESCROW-KONTRAK.md`.

| Titik | Endpoint | `data.action` | Catatan |
|---|---|---|---|
| 1. Kirim penawaran/booking | `POST /v1/booking/inquiries` | `booking.create` | |
| | `POST /v1/booking/bookings/:id/offers` | `offer.send` | hanya penawaran **promotor**; counter-offer artis tidak |
| | `POST /v1/booking/bookings/:id/accept` | `offer.accept` | hanya bila promotor yang menyetujui |
| 2. Tanda tangan kontrak | `POST /v1/booking/contracts/:id/sign/verify-otp` | `contract.sign` | semua pihak; ditolak SEBELUM OTP dikonsumsi (`request-otp` tidak digerbang) |
| | `POST /v1/booking/bookings/:id/sign` (jalur lama) | `contract.sign` | |
| 3. Bayar escrow | `POST /v1/finance/invoices/:id/checkout` | `escrow.pay` | hanya invoice `BOOKING_DP`/`BOOKING_SETTLEMENT`; tiket/Premium/Pro tidak. Sandbox `simulate-pay` (dev) tidak digerbang |
| 4. Pembatalan/denda & pencairan | `POST /v1/booking/bookings/:id/cancel` | `booking.cancel` | hanya setelah kontrak sah (ada dana/denda), termasuk klaim force majeure |
| | `POST /v1/booking/bookings/:id/show-done` | `release.confirm` | konfirmasi yang memicu pencairan & split escrow |

```ts
TokenResponse = { access_token, refresh_token, token_type: "Bearer", expires_in: 900, user: Me }
Me = { id, email, phone, display_name, avatar_url, city, genres: string[], roles: string[],
       orgs: { id, type, name, role, artist_id: string|null }[], kyc_status: "NONE"|"PENDING"|"VERIFIED"|"REJECTED",
       mfa_enabled: boolean, onboarded: boolean, premium: boolean, created_at }
Org = { id, type, name, slug, city, verified: boolean, artist_id: string|null, created_at }
KycSubmission = { id, user_id, org_id, level, full_name, id_number_masked, status, reason, created_at, decided_at }
```

## 2. Catalog (REQ-STR-03/05/07, REQ-POD/FIC, REQ-STU-01/02, REQ-ADM-02)

Publik (token opsional):

| Method & Path | Query | Respons |
|---|---|---|
| `GET /v1/catalog/home` | `city?` | `{ quick_picks: MediaItem[6], sections: { id, title, kind: "releases"\|"artists"\|"shows"\|"episodes", items: MediaItem[] }[] }` |
| `GET /v1/catalog/browse` | | `{ data: Category[] }` (tile warna — mockup Spotify 2) |
| `GET /v1/catalog/search` | `q, type?` | `{ artists: ArtistSummary[], tracks: Track[], releases: ReleaseSummary[], shows: Show[], episodes: Episode[] }` (toleran typo: pg_trgm) |
| `GET /v1/catalog/artists` | `genre?, city?, ids?` | `{ data: ArtistSummary[] }` |
| `GET /v1/catalog/artists/:idOrSlug` | | `Artist` |
| `GET /v1/catalog/releases/:id` | | `Release` |
| `GET /v1/catalog/tracks` | `ids=a,b,c` | `{ data: Track[] }` (batch hydrate) |
| `GET /v1/catalog/tracks/:id` | | `Track` |
| `GET /v1/catalog/tracks/:id/lyrics` | | `{ synced: boolean, lines: { time_ms, text }[] }` / 404 |
| `GET /v1/catalog/genres` | | `{ data: { id, name }[] }` |
| `GET /v1/catalog/shows` | `kind?: "PODCAST"\|"FICTION", category?` | `{ data: Show[] }` |
| `GET /v1/catalog/shows/:id` | | `Show & { episodes: Episode[] }` |
| `GET /v1/catalog/episodes/:id` | | `Episode & { show: Show }` |

Artist Studio (role artist/manager/label; ABAC: `artist_id ∈ token.orgs[].artist_id`):

| Method & Path | Body | Respons |
|---|---|---|
| `GET /v1/studio/artists/:artistId/releases` | | `{ data: Release[] }` (semua status) |
| `PATCH /v1/studio/artists/:artistId` | `{ bio?, image_url?, cover_url?, city?, genres? }` | `Artist` |
| `GET /v1/studio/artists/:artistId/name` | – | `{ name, verified, pending_name, pending_name_at, name_review_note, can_rename, blocked_reason: null\|"kyc"\|"role" }` |
| `PUT /v1/studio/artists/:artistId/name` | `{ name }` (2–80 karakter, tanpa karakter tak terlihat) | `{ status:"APPLIED", name }` (artis belum terverifikasi) atau `{ status:"PENDING", pending_name }` (terverifikasi → tinjauan admin). Hanya anggota **langsung** org ARTIST (OWNER/ADMIN/MEMBER) yang lolos KYC — manajer/label & VIEWER/FINANCE 403. Slug tidak berubah. 400 nama sama, 422 validasi |
| `DELETE /v1/studio/artists/:artistId/name` | – | Batalkan pengajuan → `{ ok:true }`; 409 bila tidak ada |
| `POST /v1/studio/releases` | `{ artist_id, title, type:"SINGLE"\|"EP"\|"ALBUM", release_date, genre, label?, cover_url?, explicit?, tracks: { title, duration_ms?, isrc?, explicit?, audio_url? }[] }` | `Release` (DRAFT) |
| `PATCH /v1/studio/releases/:id` | subset | `Release` |
| `POST /v1/studio/uploads` | `{ kind: "audio"\|"artwork", purpose?: "release"\|"playlist", filename, content_type, size }` | `{ upload_id, upload_url, public_url }` (dev: PUT biner ke `upload_url`). `content_type` boleh kosong — MIME audio ditentukan dari ekstensi. `purpose: "playlist"` = sampul playlist pengguna (gambar saja, ≤ 8 MB, ≥ 300 px) |
| `PUT /v1/studio/uploads/:id` | biner | `{ public_url, meta, warnings[], transcode_status }` — audio: `meta` = `AudioMeta` (format, codec, lossless, sample_rate, bit_depth, channels, bitrate_kbps, duration_ms) |
| `POST /v1/studio/uploads` `purpose: "event"` | `{ kind: "artwork", purpose: "event", org_id (uuid, WAJIB), filename (.jpg\|.jpeg\|.png), content_type, size ≤ 8 MB }` | Sama seperti purpose lain. Pengunggah harus anggota org (OWNER/ADMIN/MEMBER) bertipe PROMOTOR/VENUE (admin boleh). Galat: 400 tanpa `org_id`/`kind: audio`; 403 bukan anggota atau org bukan PROMOTOR/VENUE; 422 ekstensi/ukuran/tipe. `PUT` → 422 bila sisi pendek < 600 px. Hasil `public_url` `/v1/catalog/media/<id>.webp` (atau `.png`/`.jpg` asli bila tak lebih kecil; publik) — pakai `public_url` dari respons `PUT`. |
| `GET /internal/uploads/by-name/:name` | (khusus service/admin) | `{ name, purpose, user_id, org_id\|null, completed }`; `:name` = `<uuid>.(jpg\|jpeg\|png\|webp)` (nama dari `public_url` boleh `.png` walau tersimpan `.webp`; `name` di respons = nama tersimpan); selain itu/tidak ada → 404 |
| `GET /v1/studio/uploads/:id` | | Status pengolahan (pemilik): `{ audio_meta, transcode_status: "pending"\|"processing"\|"done"\|"failed"\|"skipped", transcode_error, renditions: { low?, normal?, high?, lossless?: { codec_label, bytes } } }` — aditif (#38): `public_url` (URL final; `null` sebelum selesai), `meta` (seperti respons `PUT`; `{}` untuk poster yang dikompaksi ke .webp), `warnings` (selalu `[]`), `processing` (bool: complete sedang berjalan). Klien memakainya untuk polling setelah `complete` timeout/409. |
| `POST /v1/studio/uploads/:id/complete` | – | Hanya bila `POST /v1/studio/uploads` mengembalikan `direct` (driver `s3`): `direct = { method: "PUT", url, headers: { content-type, content-length }, expires_in, complete_url }`. Klien PUT biner langsung ke `direct.url` (tanpa token API), lalu `POST complete_url` → respons sama dengan `PUT /v1/studio/uploads/:id`. Server memvalidasi ulang isi (ukuran, magic bytes/ffprobe). 409 bila sedang diproses/sudah selesai (klien lalu polling `GET /v1/studio/uploads/:id`); 422 bila objek belum ada/tidak valid. Bila PUT langsung gagal (CORS/CSP/403/jaringan) klien jatuh ke `PUT upload_url`. |
| `POST /v1/studio/releases/:id/submit` | | `Release` → IN_REVIEW, atau `422 { errors }` (validasi: artwork, audio, split 100%) |
| `GET /v1/studio/tracks/:id/splits` | | `{ master: Split[], publishing: Split[], fully_approved }` |
| `PUT /v1/studio/tracks/:id/splits` | `{ master: {party_name, email?, pct}[], publishing: [...] }` | sama. Diff: pihak tak berubah tetap disetujui & tak diundang ulang; pihak baru/berubah menunggu persetujuan + email undangan (`catalog.split.invited`). Hanya saat rilis DRAFT/REJECTED |
| `POST /v1/studio/splits/:splitId/approve` | | `Split` (hanya pihak yang diundang; baris tanpa email oleh pengelola artis) |
| `POST /v1/studio/splits/:splitId/resend` | | `{ ok }` kirim ulang undangan; `409` bila sudah disetujui, tanpa email, atau < 10 menit sejak undangan terakhir |

Admin QC: `GET /v1/admin/qc/releases?status=IN_REVIEW` → `{ data: Release[] }`; `POST /v1/admin/qc/releases/:id/decision` `{ approve, reason? }` → LIVE + event `catalog.release.published`. Menyetujui dikunci `409` selama ada pihak split yang belum menyetujui (setting `catalog.qc_require_split_approval`, bawaan aktif).
Tambahan (aditif, catalog): `GET /v1/catalog/browse/:id` → `{ category, artists: ArtistSummary[], releases: ReleaseSummary[], tracks: Track[] }` (href kategori = `/app/genre/:id`) · `GET /v1/catalog/media/:file` (file hasil upload, publik) · `POST /v1/studio/releases/:id/tracks` (tambah lagu) · `PATCH|DELETE /v1/studio/tracks/:id` (`{ title?, audio_url?, duration_ms?, isrc?, explicit?, track_number? }`) · `GET /v1/studio/splits/pending` (split menunggu persetujuan untuk email user) · `POST /v1/admin/qc/releases/:id/takedown` `{ reason }`. `PUT /v1/studio/uploads/:id` mengembalikan `{ public_url, meta, warnings[] }` (artwork < 3000 px & master < 24-bit = peringatan; < 16-bit/44,1 kHz = 422). Respons QC queue menyertakan `qc_signals[]` (duplikasi ISRC/judul). Split tanpa `email` = pihak pengelola sendiri → otomatis disetujui; split ber-email menunggu `approve` oleh user dengan email itu.
Internal catalog: `GET /internal/tracks/:id/media` → `{ id, status, audio_url, duration_ms, artist_id, loudness_gain_db, title, release_id }` · `GET /internal/episodes/:id/media` → `{ id, is_premium, audio_url, duration_ms, show_id, title }` · `GET /internal/artists/:id`.

```ts
MediaItem = { id, kind: "release"|"artist"|"playlist"|"show"|"episode", title, subtitle, image_url, href }
Category = { id, name, color, image_url, href }
ArtistSummary = { id, slug, name, image_url, city, genres: string[], verified, monthly_listeners }
Artist = ArtistSummary & { bio, cover_url, followers, top_tracks: Track[], releases: ReleaseSummary[], org_id }
ReleaseSummary = { id, title, type, cover_url, release_date, artist: { id, name, slug } }
Release = ReleaseSummary & { status: "DRAFT"|"IN_REVIEW"|"SCHEDULED"|"LIVE"|"REJECTED"|"TAKEN_DOWN", label, genre, upc, explicit, tracks: Track[], qc_reason }
Track = { id, title, duration_ms, explicit, isrc, track_number, play_count, has_lyrics,
          artist: { id, name, slug }, release: { id, title, cover_url } }
Show = { id, kind: "PODCAST"|"FICTION", title, publisher, description, cover_url, category, age_rating?, content_warning? }
Episode = { id, show_id, title, description, duration_ms, published_at, is_premium, season?, episode_number?, cover_url }
Split = { id, type: "MASTER"|"PUBLISHING", party_name, email, pct, approved_at }
```

## 3. Library (REQ-STR-04)

| Method & Path | Body / Query | Respons |
|---|---|---|
| `GET /v1/library/summary` | | `{ liked_count, playlists: PlaylistSummary[], followed_artists: string[], saved_releases: string[], recent_track_ids: string[] }` |
| `GET /v1/library/likes` | | `{ data: Track[] }` (hydrated dari catalog) |
| `GET /v1/library/likes/contains` | `ids=a,b` | `{ ids: string[] }` |
| `PUT /v1/library/likes/:trackId` / `DELETE` | | `{ liked: bool }`. PUT: lagu harus tayang di katalog → selain itu 404; katalog tak terjangkau → 502/504 |
| `PUT /v1/library/follows/:artistId` / `DELETE` | | `{ following: bool }`. PUT: artis tak ada di katalog → 404 |
| `GET /v1/library/follows/:artistId` | | `{ following: bool }` |
| `PUT /v1/library/releases/:releaseId` / `DELETE` | | `{ saved: bool }`. PUT: rilis tidak tayang → 404 |
| `GET /v1/library/playlists` | | `{ data: PlaylistSummary[] }` (milik user) |
| `GET /v1/library/playlists/featured` | `tag?` | `{ data: PlaylistSummary[] }` (editorial, publik) |
| `POST /v1/library/playlists` | `{ title, description?, visibility?: "PUBLIC"\|"PRIVATE"\|"COLLAB" }` | `Playlist` |
| `GET /v1/library/playlists/:id` | | `Playlist` (publik boleh tanpa token) |
| `PATCH /v1/library/playlists/:id` / `DELETE` | `{ title?, description?, visibility?, cover_url?: string\|null }` | `Playlist` — `cover_url` = berkas unggahan (`/v1/catalog/media/<file>.jpg\|png`, dari `POST /v1/studio/uploads` `purpose: "playlist"`) atau URL https; `null` = kembali ke sampul otomatis (lagu pertama). `PlaylistSummary.has_custom_cover` menandai sampul kustom. |
| `POST /v1/library/playlists/:id/items` | `{ track_id }` | `PlaylistItem` (batas 10.000). Lagu tidak ada/tidak tayang (DRAFT, REJECTED, TAKEN_DOWN) → 422 |
| `DELETE /v1/library/playlists/:id/items/:itemId` | | `{ ok }` |
| `POST /v1/library/playlists/:id/items/:itemId/move` | `{ after_item_id: string\|null }` | `{ ok }` (fractional index) |
| `GET /v1/library/history` | | `{ data: Track[] }` |

```ts
PlaylistSummary = { id, title, description, cover_url, owner: { id, name }, visibility, track_count, is_editorial }  // editorial: + tags, sort_order, published, updated_at
Playlist = PlaylistSummary & { items: { item_id, added_at, track: Track }[] }
```

### Editor playlist editorial (Back Office, izin `library.curate`)

Super Admin selalu boleh; default juga peran **Editorial** (Peran & Akses → Konten). Semua perubahan tercatat di audit log
(`editorial.create|update|publish|unpublish|reorder|items_add|delete`). Playlist editorial berpemilik `rave`; draf
(`published=false`) tidak tampil di `/featured` dan 404 untuk publik. Hapus/pindah satu lagu memakai
`DELETE …/items/:itemId` & `POST …/items/:itemId/move` di atas (kurator diizinkan untuk playlist editorial).

| Method & Path | Body / Query | Respons |
|---|---|---|
| `GET /v1/admin/library/playlists` | `?status=all\|published\|draft&q=` | `{ data: EditorialPlaylist[] }` urut `sort_order` |
| `POST /v1/admin/library/playlists` | `{ title, description?, cover_url?, tags?: string[] (≤12, a-z0-9-), published?: false }` | `201 EditorialPlaylist & { items }` (urutan terakhir) |
| `GET /v1/admin/library/playlists/:id` | | `EditorialPlaylist & { items }` |
| `PATCH /v1/admin/library/playlists/:id` | sebagian field POST; `cover_url: null` = sampul otomatis | `EditorialPlaylist & { items }` |
| `DELETE /v1/admin/library/playlists/:id` | | `{ ok }` |
| `PUT /v1/admin/library/playlists/order` | `{ ids: uuid[] }` — yang disebut di depan, sisanya mengikuti urutan lama | `{ data: EditorialPlaylist[] }` |
| `POST /v1/admin/library/playlists/:id/items` | `{ track_ids: uuid[] (1–200) }` — duplikat dilewati, lagu tak tersedia → 422 | `201 { added: PlaylistItem[], skipped_duplicates }` |

```ts
EditorialPlaylist = { id, title, description, cover_url, has_custom_cover, tags, sort_order, published, track_count, created_at, updated_at }
```

### Podcaster — acara & episode kreator (Artist Studio / Podcaster Studio)

Org yang boleh: `podcast.creator_org_types` (default `ARTIST`, `CREATOR`; Kreator = akun Podcaster tanpa profil artis,
dibuat lewat `POST /v1/orgs { type: "CREATOR" }`). Fitur dimatikan → 403; modul `modules.podcasts` mati → 503.
Katalog publik (`/v1/catalog/shows|episodes`, beranda, pencarian) hanya menampilkan episode `PUBLISHED` dari acara
`ACTIVE` yang punya ≥ 1 episode tayang. Episode embed tidak bisa diputar lewat `/v1/playback/sessions` (404) dan
tidak dihitung stream/royalti.

| Method & Path | Body / Query | Respons |
|---|---|---|
| `GET /v1/studio/podcasts` | `?org_id=` | `{ data: StudioShow[], policy: PodcastPolicy, eligible }` |
| `POST /v1/studio/podcasts` | `{ org_id, kind: "PODCAST"\|"FICTION", title, publisher, category, description?, cover_url?, explicit?, content_warning? }` | `201 StudioShow` (batas `podcast.max_shows_per_org` → 422) |
| `GET /v1/studio/podcasts/:id` | | `StudioShow & { episodes: StudioEpisode[], policy }` (semua status) |
| `PATCH /v1/studio/podcasts/:id` · `DELETE …/:id` | sebagian field POST · (OWNER/ADMIN) | `StudioShow` · `{ ok }` |
| `POST /v1/studio/podcasts/:id/episodes` | `{ title, description?, source: "upload"\|"embed", audio_url? (upload purpose podcast milik user), embed_code? (kode iframe / URL), is_premium?, season?, episode_number?, publish? }` | `201 StudioEpisode` — `publish:true` → `PENDING` bila `podcast.require_review`, selain itu `PUBLISHED`; tanpa → `DRAFT` |
| `PATCH /v1/studio/podcasts/:id/episodes/:episodeId` | sebagian field + `publish?: boolean` | `StudioEpisode` — ubah isi episode tayang/ditolak saat tinjauan wajib → kembali `PENDING` |
| `DELETE /v1/studio/podcasts/:id/episodes/:episodeId` | | `{ ok }` |
| `POST /v1/studio/podcasts/embed/preview` | `{ embed_code }` | `{ provider, src, kind: "audio"\|"video", height }` (422 bila tidak valid) |

Embed (`packages/domain/src/podcast.ts`): platform `spotify`, `youtube` (→ youtube-nocookie), `apple`, `soundcloud`,
`anchor` (Spotify for Creators), dibatasi `podcast.embed_providers`. Server hanya mengambil `src` iframe/URL, memvalidasi
host + pola path, lalu menyimpan URL embed kanonik — HTML kreator tidak pernah disimpan atau dirender. Klien merender
iframe ber-`sandbox`. Episode embed tidak bisa Premium.

Upload audio episode: `POST /v1/studio/uploads { kind: "audio", purpose: "podcast" }` — batas `upload.podcast_max_mb`,
durasi ≤ `podcast.max_episode_minutes`, tanpa standar master lagu (MP3/22 kHz diterima) dan tanpa transcoding (diputar
dari berkas asli). Sampul acara: `{ kind: "artwork", purpose: "podcast" }` ≥ `upload.cover_min_px`.

```ts
StudioShow = { id, org_id, kind, title, publisher, description, category, cover_url, explicit, content_warning, status: "ACTIVE"|"HIDDEN", hidden_reason, episode_count, published_count, pending_count, created_at, updated_at }
StudioEpisode = { id, show_id, title, description, status: "DRAFT"|"PENDING"|"PUBLISHED"|"REJECTED"|"HIDDEN", source, audio_url, audio_preview_url (bertanda tangan 1 jam), embed: { provider, src, kind, height }|null, duration_ms, is_premium, season, episode_number, cover_url, review_note, submitted_at, reviewed_at, published_at, created_at, updated_at }
Episode (publik) += { source: "upload"|"embed", embed: { provider, src, kind, height }|null }
```

### Moderasi podcast (Back Office, izin `podcast.moderate`; default Content QC & Editorial)

| Method & Path | Body / Query | Respons |
|---|---|---|
| `GET /v1/admin/podcasts/episodes` | `?status=PENDING\|PUBLISHED\|REJECTED\|HIDDEN\|DRAFT\|all&q=` | `{ data: (StudioEpisode & { show })[], pending }` |
| `POST /v1/admin/podcasts/episodes/:id/decision` | `{ action: "approve"\|"reject"\|"hide", reason? }` — reject/hide wajib alasan ≥ 5 | `StudioEpisode` |
| `GET /v1/admin/podcasts/shows` | `?q=&origin=all\|creator` | `{ data: StudioShow[] }` |
| `POST /v1/admin/podcasts/shows/:id/visibility` | `{ hidden, reason? }` (sembunyikan wajib alasan) | `StudioShow` |

Audit: `podcast.show.create|update|delete|hide|unhide`, `podcast.episode.create|update|delete|approve|reject|hide`.

### Kebijakan Upload & Live (Pengaturan Super Admin)

- **Upload** (`upload.*` + `storage.max_upload_mb|allowed_*_types|quota_uploads_gb`): kuota per akun
  `upload.user_quota_gb` (422), batas upload baru per 24 jam `upload.daily_limit` (429) — admin dikecualikan;
  `upload.artwork_min_px` (0 = hanya peringatan) untuk artwork rilis.
- **Live**: `live.allowed_org_types` (403 saat membuat siaran), `live.max_open_per_org` (422), `live.ticketed_enabled`
  (403 untuk akses `TICKET`), `live.chat_max_chars` (400).

## 4. Playback & Analytics (REQ-STR-01/02, REQ-WEB-04, REQ-STU-03)

| Method & Path | Auth | Body / Query | Respons |
|---|---|---|---|
| `POST /v1/playback/sessions` | opsional | `{ track_id? , episode_id?, quality: "auto"\|"low"\|"normal"\|"high"\|"lossless" }` | `PlaybackSession` — anonim → `preview_only: true` (30 dtk); episode premium tanpa premium → 402. **`high` (AAC 320) & `lossless` (FLAC) khusus Premium**: non-Premium/anonim diturunkan ke `normal` (AAC 160) dengan `quality_capped: "premium"\|"preview"`; `codec_label` mengikuti berkas yang benar-benar diputar (mis. `FLAC 24/96`). Master lossless tanpa rendisi standar → 503 untuk non-Premium (tidak pernah membocorkan FLAC). |
| `GET /v1/playback/stream/:sessionId` | – (URL bertanda tangan `?exp&sig`) | | 302 ke sumber media |
| `POST /v1/events/play` | opsional | `{ events: { session_id, track_id?, episode_id?, type: "start"\|"progress"\|"complete"\|"skip", position_ms, played_ms, at }[] }` | `{ accepted: n, qualified: n }` (qualified ≥ 30 dtk → event `playback.stream.qualified`) |
| `POST /v1/events/offline-plays` | ✓ | putar dari unduhan offline (Premium) — lihat §12 | `{ results: { seq, status: "accepted"\|"duplicate"\|"rejected" }[] }` |
| `GET /v1/analytics/artists/:artistId/summary` | pemilik / izin `users.view` | `days=28` | `ArtistAnalytics` |
| `GET /v1/analytics/artists/:artistId/export.csv` | pemilik/admin | `days` | CSV |

```ts
PlaybackSession = { session_id, stream_url, expires_at, quality, codec_label: "AAC 64"|"AAC 160"|"AAC 320"|"FLAC 16/44.1",
                    loudness_gain_db, preview_only: boolean, preview_ms: number|null, duration_ms }
ArtistAnalytics = { artist_id, days, streams, listeners, followers_gained, save_rate, skip_rate,
  daily: { date, streams, listeners }[], top_cities: { city, listeners }[] /* k-anon ≥50, sisanya "Lainnya" */,
  top_tracks: { track_id, title, streams }[], sources: { source, pct }[], age_groups: { group, pct }[] }
```

Internal: `GET /internal/analytics/artists/:artistId/epk` → `{ monthly_listeners, growth_90d_pct, top_cities, age_groups, engagement_rate }`; `GET /internal/analytics/city-listeners?city=` → `{ data: { artist_id, listeners }[] }`.
Catatan playback: body sesi boleh menyertakan `source: "editorial"|"search"|"profile"|"library"|"playlist"|"radio"|"other"` (atribusi sumber stream). `listeners` di `ArtistAnalytics` = pendengar unik 28 hari terakhir (bukan jumlah window `days`). Respons EPK internal juga memuat `streams_28d`. `city-listeners` mengembalikan angka mentah — pemanggil wajib `kSafe()` saat menampilkan. Stream ditandai fraud (`RATE_LIMIT` >120 qualified/jam, `LOOP_31S` 5 sesi beruntun berhenti < 35 dtk) tidak dihitung & tidak dipublikasikan.

## 5. Booking / Off-Air (REQ-B2B-01..13)

| Method & Path | Aktor | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/booking/artists/:artistId/epk` | publik (metrik sensitif hanya promotor terverifikasi) | `?token=` link privat | `Epk` |
| `PUT /v1/booking/artists/:artistId/epk` | manajemen | `EpkContent` | `Epk` |
| `POST /v1/booking/artists/:artistId/epk/share` | manajemen | `{ expires_in_days }` | `{ url, token, expires_at }` |
| `GET /v1/booking/artists/:artistId/rate-card` | publik/promotor | | `RateCard` (difilter sesuai visibilitas) |
| `PUT /v1/booking/artists/:artistId/rate-card` | manajemen | `{ visibility: "PUBLIC"\|"VERIFIED_PROMOTOR"\|"BY_REQUEST", valid_from?, valid_to?, items: RateItem[] }` | `RateCard` (audit log) |
| `GET /v1/booking/artists/:artistId/calendar` | manajemen | `from, to` | `{ data: CalendarSlot[] }` |
| `GET /v1/booking/artists/:artistId/availability` | publik | `from, to` | `{ data: { date, status: "AVAILABLE"\|"HOLD"\|"BUSY" }[] }` (tanpa detail privat) |
| `POST /v1/booking/artists/:artistId/calendar/blocks` | manajemen | `{ start_date, end_date, status: "BLOCKED"\|"TRAVEL", note? }` | `CalendarSlot` (409 bila bentrok) |
| `DELETE /v1/booking/calendar/:slotId` | manajemen | | `{ ok }` |
| `PUT /v1/booking/artists/:artistId/fee-splits` | manajemen | `{ items: { label, party_id?, pct }[] }` | `{ items }` (REQ-B2B-13) |
| `GET /v1/booking/discovery` | promotor | `city?, genre?, budget_max?, date?, format?, category?` | `{ data: DiscoveryResult[] }` |
| `POST /v1/booking/inquiries` | promotor (org PROMOTOR) **Idempotency-Key** | `{ artist_id, promotor_org_id, event_name, event_date, start_time, duration_min, city, venue, capacity, category, format, budget, notes?, hold?: bool }` | `Booking` (INQUIRY) |
| `GET /v1/booking/bookings` | pihak terkait | `side: "artist"\|"promotor", artist_id?, org_id?, status?` | `{ data: BookingSummary[] }` |
| `GET /v1/booking/bookings/:id` | pihak terkait/admin | | `Booking` |
| `POST /v1/booking/bookings/:id/offers` | manajemen/promotor **Idempotency-Key** | `{ fee, dp_pct (default 50), settlement_days_before (default 7), rider_notes?, message? }` | `Booking` (NEGOTIATING) |
| `POST /v1/booking/bookings/:id/messages` | pihak terkait | `{ body }` | `Message` |
| `POST /v1/booking/bookings/:id/accept` | pihak lawan dari pengirim offer terakhir | | `Booking` → AGREED → (otomatis) CONTRACT_SENT |
| `POST /v1/booking/bookings/:id/decline` | pihak terkait | `{ reason }` | `Booking` |
| `POST /v1/booking/bookings/:id/sign` | penandatangan **Idempotency-Key** | `{ signer_name }` | `Booking` (SIGNED bila semua pihak) — PSrE mock |
| `POST /v1/booking/bookings/:id/show-done` | kedua pihak | | `Booking` (COMPLETED bila keduanya) |
| `POST /v1/booking/bookings/:id/cancel` | pihak terkait | `{ reason, force_majeure?: bool }` | `Booking & { cancellation: CancellationOutcome }` |
| `POST /v1/booking/bookings/:id/ratings` | pihak COMPLETED | `{ scores: Record<string, 1..5>, comment? }` | `{ submitted: true, revealed: bool }` (double-blind) |
| `POST /v1/booking/bookings/:id/disputes` | pihak terkait | `{ reason }` | `Dispute` |
| `GET /v1/booking/contracts/:id` | pihak terkait | | `Contract` |
| `GET /v1/admin/disputes` / `POST /v1/admin/disputes/:id/resolve` | admin (`dispute.resolve`) | `{ outcome: "RELEASE_TO_ARTIST"\|"REFUND_PROMOTOR", note }` | `Dispute` |

```ts
RateItem = { category: "KAMPUS"|"PENSI"|"FESTIVAL"|"KORPORAT"|"WEDDING"|"CAFE_CLUB"|"SHOWCASE",
             format: "FULL_BAND"|"AKUSTIK"|"DJ_SOLO", zone: "DALAM_KOTA"|"JAWA"|"LUAR_JAWA"|"LUAR_NEGERI",
             duration_min, fee, rider_estimate, accommodation_by_promotor: bool, transport_by_promotor: bool }
RateCard = { artist_id, visibility, valid_from, valid_to, from_fee, items: RateItem[] /* kosong bila tidak berhak */ }
EpkContent = { bio_short, bio_long, press_photos: string[], videos: string[], press_quotes: { quote, source }[],
               achievements: string[], rider: object /* Lampiran C */, members: { name, role }[],
               public_metrics: string[] /* metrik yang tampil publik */ }
Epk = EpkContent & { artist: ArtistSummary & { verified }, stats: { monthly_listeners, growth_90d_pct, top_cities: {city,listeners}[],
        age_groups, shows_12m, avg_rating, on_time_rate }, rate_card: { from_fee: number|null, visibility },
        contact: { name, email, phone } /* disamarkan "***" sampai BOOKED */ , updated_at }
CalendarSlot = { id, artist_id, start_date, end_date, status, booking_id, note }
DiscoveryResult = { artist: ArtistSummary, from_fee: number|null, audience_match: number /*0-100*/,
                    listeners_in_city: number|null, avg_rating: number|null, shows_12m, available: boolean|null }
BookingSummary = { id, status, status_label, artist: {id,name,image_url}, promotor_org: {id,name}, event_name, event_date,
                   city, venue, category, format, latest_fee, budget, updated_at }
Booking = BookingSummary & { start_time, duration_min, capacity, notes, hold_expires_at,
  offers: { id, by_party: "promotor"|"management", fee, dp_pct, settlement_days_before, rider_notes, message, created_at }[],
  messages: { id, by_party, author_name, body, created_at }[],
  timeline: { from_status, to_status, actor, note, created_at }[],
  contract: Contract | null, invoice: { service_fee, dp, settlement, total_promotor, artist_commission } | null,
  contact: { name, email, phone }, my_party: "promotor"|"management"|"admin",
  signatures: { party, signer_name, signed_at }[], show_done: { promotor: bool, management: bool },
  rating: { mine_submitted: bool, revealed: bool, received?: { scores, comment } }, dispute: Dispute | null }
Contract = { id, booking_id, template_version, body_markdown, sha256, status: "SENT"|"SIGNED"|"VOID", created_at, signed_at }
Dispute = { id, booking_id, by_party, reason, status: "OPEN"|"RESOLVED", outcome, note, created_at, escalated_at: ISO|null, age_days?: number /* hanya rute admin */ }
```

**Catatan implementasi booking (v1):**
- Tambahan endpoint: `GET /v1/booking/artists/:artistId/fee-splits` (manajemen).
- `Booking` juga memuat `cancellation` (hasil matriks §7.3 bila dibatalkan) dan `payment: { dp_paid, settlement_paid }`.
- `Epk.stats.*` bernilai `null`/`[]` bila metrik tidak ada di `public_metrics` dan viewer bukan manajemen/promotor terverifikasi/link share. `top_cities` hanya segmen ≥ k=50.
- `EpkContent.rider` (semua opsional): `{ personnel?: { performers, crew, total_travel }, stage?: { min_width_m, min_depth_m, riser: string[] }, pa_system?: { min_spl_db, foh_console: string[] }, monitors?: { wedges, iem_channels }, backline?: { item, spec, substitutable }[], input_list?: { ch, source, mic }[], soundcheck_minutes?, hospitality?: { green_room, meals, hotel_rooms, transport } }`. PUT menolak bentuk lain (mis. `backline` string → 400; baris backline dengan `item` kosong dibuang; kunci tak dikenal diabaikan). GET menormalisasi data lama (string → daftar, angka teks → angka, bentuk rusak dibuang) sehingga daftar selalu array.
- Share link: `url` = `/epk/<slug>?token=<token>`; FE memanggil `GET /v1/booking/artists/<slug>/epk?token=`.
- Discovery dengan `date` hanya mengembalikan artis yang available. Tanpa data playback, Audience Match memakai heuristik kota asal artis.
- `cancel`/`decline` sebelum SIGNED → `WITHDRAWN` ("Ditarik Promotor") bila dipanggil promotor, `DECLINED` ("Ditolak") bila dipanggil pihak artis/manajemen (kontrak SENT di-VOID; tanpa dana/escrow, tanpa `booking.cancelled`). Status `WITHDRAWN` (baru, terminal) melepas slot kalender seperti `DECLINED`; booking lama tetap `DECLINED`. Setelah SIGNED → `CANCELLED_BY_*`/`FORCE_MAJEURE` + event `booking.cancelled` berisi jumlah refund/forfeit.
- `show-done`: normalnya hanya saat `SHOW_DAY` (job memajukan BOOKED_AND_SECURED → SHOW_DAY pada hari-H). **Dev fast clock** (`RAVE_FAST_CLOCK=1`, default aktif bila NODE_ENV≠production): show-done boleh kapan saja setelah BOOKED_AND_SECURED, auto-complete 60 dtk, jendela dispute finance 30 dtk.
- **Eskalasi sengketa (#11):** job `dispute-escalation` menandai sengketa `OPEN` yang lebih tua dari `booking.dispute_escalation_days` (default 14 hari, Super Admin → Booking) dengan `escalated_at` + event `booking.dispute.escalated` (notifikasi ke kedua pihak) + audit `dispute.escalate`. **Dana tetap ditahan di escrow; status booking tidak berubah; tidak ada refund/pencairan otomatis** — hanya putusan mediator yang melepas dana. `GET /v1/admin/disputes` menambah `age_days` & `escalated_at` pada tiap `Dispute` dan mengurutkan: OPEN dulu, yang dieskalasi dulu, lalu tertua dulu.
- Admin resolve dispute: `RELEASE_TO_ARTIST` → SETTLED + pencairan; `REFUND_PROMOTOR` → CANCELLED_BY_ARTIST + refund penuh (event `booking.dispute.resolved`).

## Matriks peran org artis/manajemen (#46)

Satu aturan pusat (`canActForArtist` / `assertActForArtist` / `managedArtistIds(u, aksi)` di `@rave/service-kit`) dipakai catalog (Studio), booking, ticketing (line-up), playback (analitik), dan finance (baca). Berlaku untuk klaim org yang memiliki `artistId` (org ARTIST sendiri atau MANAGEMENT/LABEL yang mengelola artis itu).

| Aksi | OWNER | ADMIN | MEMBER | FINANCE | VIEWER |
|---|---|---|---|---|---|
| Baca (Studio, booking, EPK, kalender, analitik, line-up masuk) | ya | ya | ya | ya | ya |
| Tulis (Studio: rilis/lagu/profil/split; booking: offer, pesan, rating, EPK, rate card, kalender; setujui/tolak line-up) | ya | ya | ya | tidak (403) | tidak (403) |
| Tanda tangan kontrak (pihak promotor, manajemen, artis) | ya, bila `kyc` | ya, bila `kyc` | ya, bila `kyc` | tidak (403) | tidak (403) |

- Tanda tangan butuh akun terverifikasi (klaim token `kyc === true`) **dan** peran OWNER/ADMIN/MEMBER di org pihak tersebut; satu akun tetap tidak boleh mewakili dua pihak.
- Tidak berubah: keputusan berdampak ke pendengar (`offline_allowed`) = OWNER/ADMIN; penarikan dana = OWNER/FINANCE; RAVE Pro = OWNER/ADMIN. FINANCE tetap boleh membaca data finansial menurut aturan finance.
- Di Studio, metode GET/HEAD dihitung baca, selain itu tulis. 403 berupa Problem Details dengan pesan yang membedakan: bukan pengelola artis, peran hanya-baca, atau verifikasi akun (KYC) diperlukan.
- Sisi promotor (booking): aturan yang sama pada org PROMOTOR booking itu. VIEWER/FINANCE promotor boleh membaca (GET booking, kontrak, daftar) tetapi 403 untuk inquiry (`POST /v1/booking/inquiries`), offer, accept, decline, cancel, pesan, rating, dispute, dan tanda tangan; OWNER/ADMIN/MEMBER boleh menulis. Peran yang kurang tidak "jatuh" ke jalur manajemen/admin lewat klaim lain. Endpoint finance/invoice promotor tidak berubah. Jalur tanda tangan lama `POST /v1/booking/bookings/:id/sign` ikut mewajibkan KYC + peran OWNER/ADMIN/MEMBER.
- Sisi event ticketing (`assertOrg` per org event) tidak diubah.

## 6. Finance (REQ-B2B-04, REQ-PAY-01..05)

| Method & Path | Aktor | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/finance/invoices` | ✓ | `reference_id?` (bookingId/orderId) | `{ data: Invoice[] }` milik user/org-nya |
| `GET /v1/finance/invoices/:id` | pemilik | | `Invoice` |
| `POST /v1/finance/invoices/:id/simulate-pay` | pemilik (**dev sandbox**) **Idempotency-Key** | `{ method: "VA"\|"QRIS"\|"EWALLET"\|"CARD" }` | `Invoice` (memanggil webhook PG bertanda tangan HMAC) |
| `POST /v1/webhooks/pg/:provider` | PG (HMAC `x-pg-signature`) | `{ event_id, intent_id, status: "PAID"\|"FAILED", amount, paid_at }` | `{ ok }` idempoten per `event_id` |
| `GET /v1/finance/escrow/:referenceId` | pihak terkait | | `EscrowStatus` |
| `GET /v1/finance/wallets/:partyId` | anggota org (keanggotaan dibaca ulang dari IAM; IAM mati → 503) / user / izin `finance.view` | | `Wallet` (+`bank_account?: { bank, number_masked, holder, review_status, review_reason, reviewed_at }`; `payouts[].bank_review`) |
| `POST /v1/finance/payouts` | OWNER/FINANCE **Idempotency-Key** | `{ party_id, amount, bank_account: { bank, number, holder } }` | `Payout` (+`bank_review`: `matched`\|`approved`\|`legacy`\|`needs_review` ⇒ payout dibuat tetapi **ditahan**: approve/reveal/complete → 409, job melewati). Rekening `rejected` → **422**. Nama pemilik rekening dicocokkan dengan nama KYC (gelar di ujung nama, tanda baca & urutan diabaikan); rekening org selalu `needs_review` |
| `GET /v1/admin/finance/bank-accounts` | izin `finance.view`\|`finance.payout` | `status?` (`needs_review` bawaan) | `{ data: { party_id, bank, number (tersamar), holder, version, review_status, review_reason: "name_mismatch"\|"organization"\|"kyc_name_unavailable", kyc_name (hanya `finance.payout`; tiap daftar dicatat di audit), open_payouts, ... }[] }` |
| `POST /v1/admin/finance/bank-accounts/:partyId/decision` | izin `finance.payout` (tidak boleh rekening milik sendiri/orgnya) | `{ decision: "approve"\|"reject", version, note? }` (`note` ≥5 karakter bila reject) | `{ party_id, review_status, payouts_affected }`; `version` basi / sudah diputus → 409. Payout tertahan untuk rekening yang ditolak dibatalkan manual lewat `/payouts/:id/reject` |
| `GET /v1/admin/finance/ledger` | admin | `account?` | `{ data: LedgerTxn[] }` |
| `GET /v1/admin/finance/reconciliation` | admin | | `{ balanced: bool, total_debit, total_credit, accounts: { account, balance }[], last_run_at }` |

```ts
Invoice = { id, purpose: "BOOKING_DP"|"BOOKING_SETTLEMENT"|"TICKET_ORDER", reference_id, amount, status: "PENDING"|"PAID"|"EXPIRED"|"FAILED",
            due_at, paid_at, payer_user_id, payer_org_id, description, va_number, qris_payload }
EscrowStatus = { reference_id, status: "AWAITING_DP"|"DP_RECEIVED"|"PAID_IN_FULL"|"HELD"|"RELEASED"|"REFUNDED"|"PARTIAL_REFUND",
                 held_amount, released_amount, refunded_amount, invoices: Invoice[] }
Wallet = { party_id, balances: { royalty, offair, ticket, merch, tip, total }, transactions: { id, source, amount, description, created_at }[] }
Payout = { id, party_id, amount, status: "REQUESTED"|"PROCESSING"|"COMPLETED"|"FAILED", created_at }
```

Internal: `POST /internal/invoices` `{ purpose, reference_id, amount, payer_user_id, payer_org_id?, description, due_at, metadata?: { event_id, promotor_org_id, service_fee? } }` → `Invoice` (dipakai ticketing; `metadata.event_id` mengelompokkan escrow tiket per event).

**Catatan implementasi finance (v1):**
- `Invoice` juga memuat `escrow_amount`, `fee_amount` (service fee platform; DP = DP fee + service fee promotor), `depends_on` (pelunasan menunggu DP → simulate-pay 422 bila DP belum lunas).
- `EscrowStatus` juga memuat `fee`, `release_at` (jadwal pencairan setelah jendela dispute). Status `HELD` = dibekukan (dispute/force majeure).
- `Wallet` juga memuat `payouts[]` dan `bank_account { bank, number_masked, holder }`. Party = org id atau user id; payout min Rp 50.000, sumber didebit berurutan offair → royalty → ticket → merch → tip.
- Webhook PG: header `x-pg-signature: t=<unix>,v1=<hex HMAC-SHA256(PG_WEBHOOK_SECRET, "<t>.<raw body>")>`, toleransi 300 dtk; idempoten per `event_id`. `simulate-pay` hanya di non-produksi.
- `POST /internal/invoices` menerima `metadata: { event_id, promotor_org_id?, service_fee? }` → saat PAID dicatat ke `liability:escrow:event:<event_id>` (+ `revenue:service_fee:ticket`); escrow event `reference_id = "event:<event_id>"`. Unik per `(purpose, reference_id)` → panggilan ulang mengembalikan invoice yang sama.
- Pencairan: komisi artis 7% → `revenue:commission:offair`; sisa dialokasikan per split (largest remainder), PPh dipotong per baris → `liability:tax_withholding:pph`, neto → `liability:payable:<party>:offair`.


### 6a. RAVE Pro — langganan B2B organisasi (BRD §4.1, REQ-PAY-03)

Pemilik data: **finance** (`pro_subscriptions`, `pro_orders`). Domain murni: `packages/domain/src/pro.ts` (harga, PPN, prorata, matriks fitur, siklus hidup).

| Endpoint | Akses | Keterangan |
|---|---|---|
| `GET /v1/pro/plans?org_type=` | publik | Katalog paket: harga bulanan/tahunan (sebelum PPN), PPN, diskon tahunan, take rate standar vs Pro, batas roster |
| `GET /v1/pro/orgs/:orgId` | anggota org | Langganan, pesanan menunggu (+invoice), riwayat tagihan, katalog |
| `POST /v1/pro/orgs/:orgId/quote` `{plan, cycle}` | anggota org | Harga + kredit prorata + PPN; `mode` = `NEW`/`UPGRADE`/`SCHEDULE`/`CURRENT` |
| `POST /v1/pro/orgs/:orgId/checkout` `{plan, cycle}` | OWNER/ADMIN | Baru/upgrade → invoice `SUBSCRIPTION` (idempoten untuk paket sama); downgrade/ganti ke bulanan → `{scheduled: true}` |
| `POST /v1/pro/orgs/:orgId/cancel` · `/resume` · `DELETE …/scheduled-change` | OWNER/ADMIN | Berhenti di akhir periode / lanjutkan / batalkan jadwal |
| `GET /v1/admin/pro/subscriptions?status=&q=` · `GET /v1/admin/pro/orgs/:orgId` | `finance.view` / `billing.manage` | Ringkasan (MRR, aktif per paket, masa tenggang, churn) + daftar |
| `POST /v1/admin/pro/orgs/:orgId/grant` `{plan, months, reason}` · `/revoke` `{reason}` | `billing.manage` | Paket komplimen (tidak menimpa langganan berbayar) / cabut |
| `GET /v1/admin/reports/pro` | Super Admin | Laporan layanan |
| `GET /v1/pro/orgs/:orgId/orders/:orderId/invoice.pdf` · `GET /v1/admin/pro/orders/:orderId/invoice.pdf` | OWNER/ADMIN/FINANCE org · `finance.view`/`billing.manage` | Invoice PDF (attachment, `private, no-store`); bahasa dari `Accept-Language` atau `?lang=id\|en` — hanya berlaku pada render pertama: invoice lunas disimpan permanen satu versi (bahasa & isi dibekukan, byte identik dengan lampiran email); berkas tersimpan tak utuh → 503; bukan milik/ID tak dikenal → 404; rate limit 20/menit |
| `GET /v1/booking/pro/insights?org_id=&days=` · `/insights.csv` | anggota org Pro | Insight Pro; tanpa langganan → **402** `code: PRO_REQUIRED`; CSV paket Pro & Label |

Aturan: pembayaran → `finance.pro.changed` (booking: proyeksi take rate; iam: `orgs[].pro` & batas roster; notification). Take rate Pro dihitung per pihak dan **dikunci di booking saat kontrak dibuat** (`bookings.commission_*`). Job `pro-lifecycle` (tiap menit): tagihan perpanjangan `subscription.pro_renewal_invoice_days` hari sebelum akhir periode (`finance.pro.renewal_due`), masa tenggang `subscription.pro_grace_days`, lalu `EXPIRED`. Jurnal: kas → `revenue:subscription:pro` + `liability:tax:ppn_out`. Batas roster manajemen tanpa Pro / per paket → **402** `PRO_REQUIRED` di `POST /v1/orgs/:id/manage-artist`.

### 6b. Royalti streaming bulanan (BRD §4.3, §7.5, REQ-ROY-02..04)

Pemilik: **finance** (`royalty_periods`, `royalty_tracks`, `royalty_lines`, `royalty_statements`, `royalty_reserves`). Domain murni: `packages/domain/src/royalty.ts`. Data mentah dari service pemilik lewat internal API: playback `/internal/royalty/streams` (stream qualified non-fraud per pendengar×lagu & kota), iam `/internal/royalty/premium` + `/internal/users/resolve-emails`, ads `/internal/royalty/impressions` (impresi berbayar selesai), catalog `/internal/royalty/rights` (ISRC, org artis, split).

| Endpoint | Akses | Keterangan |
|---|---|---|
| `GET /v1/royalty/statements?party_id=` | anggota org / akun sendiri / admin keuangan | Daftar statement terbit, ringkasan (diterima, cadangan, dibawa, ditahan), lagu tertahan `held_tracks: { period, track_id, title, total, held_reason: "SPLIT_PENDING"\|"NO_RIGHTS"\|"NO_PAYEE" }[]` (periode terbit, belum dilepas; muncul walau org belum punya statement), periode berikutnya |
| `GET /v1/royalty/statements/:period?party_id=` · `/export.csv` | idem | Statement: waterfall bruto→saldo, per sumber, per kota, per lagu × hak, `held_tracks: { track_id, title, total, held_reason, released_in }[]` lagu org yang ditahan di periode itu (aditif) |
| `GET /v1/admin/royalty/periods` · `/:period` | `royalty.manage` / `finance.view` | Daftar & detail periode (parameter beku, pendapatan, anomali, lagu teratas, statement pihak, pihak belum terdaftar) |
| `POST /v1/admin/royalty/periods/:period/compute` `{ad_revenue_idr, premium_revenue_idr?, note?}` | `royalty.manage` | Hitung/hitung ulang draf (hanya periode yang sudah berakhir; dev: `ROYALTY_ALLOW_OPEN_PERIOD`) |
| `POST …/approve` · `/reopen` · `/publish` | `royalty.manage` | Setujui (penyetuju ≠ penghitung kecuali Super Admin) · kembali ke draf · terbitkan (idempoten) |
| `GET …/lines.csv` · `/lmkn.xlsx` · `/usage.csv` | `royalty.manage` / `finance.view` | Rincian per pihak · **Laporan Penggunaan Musik LMKN** (template resmi `services/finance/assets/lmkn-template.xlsx` terisi: identitas & ringkasan, log harian per lagu — tanggal, jam pertama, judul, pencipta, artis, label, frekuensi, durasi, jenis "Rekaman", ISRC) · log yang sama sebagai CSV untuk unggah massal SILM |
| `GET /v1/admin/reports/royalty` | Super Admin | Laporan layanan |

Aturan: pihak split tanpa email → org artis; email terdaftar → akun pengguna; email belum terdaftar → **tak bertuan** (ditahan, diklaim di periode berikutnya setelah mendaftar). Split belum disetujui / registri kosong → lagu **ditahan** dan dilepas otomatis saat lengkap. Jurnal terbit: `expense:royalty:streaming` (+ pelepasan `liability:royalty:held|unclaimed`, + `liability:royalty:carry:<pihak>`) → `liability:payable:<pihak>:royalty`, `liability:royalty:reserve:<pihak>`, `liability:tax_withholding:pph`, `liability:royalty:carry:<pihak>`. Job `royalty-cycle`: draf otomatis tgl `royalty.compute_day`, terbit otomatis tgl `royalty.statement_day` bila sudah disetujui, pelepasan cadangan setelah `royalty.reserve_release_months`. Event: `finance.royalty.statement_issued`, `finance.royalty.reserve_released`, `finance.royalty.held` `{ period, orgId, count, total, tracks[≤20] }` (sekali per org artis per periode terbit bila ada lagu tertahan) (notifikasi), `finance.royalty.period_published` `{ period, closedThrough, publishedAt }` saat periode terbit (playback: batas retensi log putar mentah `play_events`).

### 6c. Langganan Premium — fan B2C (Individu, Pelajar, Duo)

Model **prabayar per periode** (tidak ada debit otomatis): pengguna membayar tagihan per periode lewat penyedia pembayaran aktif (Midtrans Snap / sandbox dev) memakai endpoint invoice yang sama dengan tiket & RAVE Pro.

**Pemilik data.** finance = tagihan, ledger, siklus langganan (`premium_subscriptions`, `premium_orders`, `invoices`); iam = masa member efektif (`users.member_type|member_until|member_source`, satu-satunya penulis), masa coba, verifikasi pelajar, Duo. Domain murni: `packages/domain/src/premium.ts`.

**Gateway.** `/v1/premium/trial`, `/v1/premium/student`, `/v1/premium/duo`, `/v1/admin/premium/student-verifications` → **iam**; `/v1/premium/*` lainnya, `/v1/admin/premium/*` lainnya, `/v1/admin/reports/premium` → **finance**. Mode pemeliharaan: semua `GET` tetap jalan; `POST/DELETE` pengguna ke `/v1/premium/*` (checkout, masa coba, Duo, pengajuan pelajar) → `503 …/maintenance`; back office (`/v1/admin/*`) & webhook pembayaran (`/v1/webhooks/pg/*`) tetap dilayani — pembayaran yang masuk saat pemeliharaan tetap diterapkan.

**Pengaturan** (Super Admin → Pengaturan → Langganan; publik di `GET /v1/platform/config` kecuali ditandai):

| Kunci | Default | Arti |
|---|---|---|
| `subscription.enabled` | `false` | Penjualan dibuka. Mati → `POST /v1/premium/checkout` & `/trial` → 409 `PREMIUM_CLOSED` (Super Admin tetap boleh, untuk uji). Langganan berjalan, perpanjangan, Duo, pengajuan pelajar tetap berfungsi |
| `subscription.price_individual_idr` · `_student_idr` · `_duo_idr` | 49.900 · 24.900 · 64.900 | Harga **per bulan, termasuk PPN** |
| `subscription.yearly_discount_pct` | 17 | Tahunan = 12 × bulanan − diskon, dibulatkan ke Rp100 |
| `finance.subscription_ppn_pct` | 11 | Tarif PPN untuk memisahkan DPP & PPN (sama dengan DPP pool royalti). Dibekukan per tagihan saat terbit |
| `subscription.trial_days` | 30 | Masa coba Individu gratis, sekali per akun & per email/nomor; 0 = tanpa masa coba |
| `subscription.renewal_reminder_days` | 3 | Tagihan perpanjangan terbit + pengingat (in-app + email) N hari sebelum periode berakhir |
| `subscription.grace_days` | 7 | Masa tenggang setelah periode berakhir bila tagihan perpanjangan belum dibayar |
| `subscription.student_verify_months` | 12 | Masa berlaku verifikasi pelajar |
| `subscription.checkout_hours` (tidak publik) | 24 | Batas bayar tagihan checkout baru |

#### Tipe

```ts
PremiumPlan = "INDIVIDUAL" | "STUDENT" | "DUO";   BillingCycle = "MONTHLY" | "YEARLY"
Quote = { plan, cycle, list_price, discount, total, dpp, ppn, ppn_pct }          // total = dpp + ppn (termasuk PPN)
PlanCard = { plan, label, seats: 1|2, requires_student_verification, monthly, yearly, yearly_per_month, yearly_saving,
             quotes: { MONTHLY: Quote, YEARLY: Quote } }
Membership = { member_type: "FREE"|PremiumPlan, member_until: string|null, member_paid_until: string|null,
               member_source: "ADMIN"|"SUBSCRIPTION"|"TRIAL"|"DUO"|null, active: boolean, unlimited: boolean }
Trial = { days, used, available, reason: string|null, started_at, ends_at }
Student = { status: "NONE"|"PENDING"|"APPROVED"|"EXPIRED"|"REJECTED", verified: boolean, valid_until: string|null,
            institution: string|null, pending_id: string|null, submitted_at: string|null, rejection_reason: string|null }
Duo = { role: "OWNER"|"MEMBER"|null, can_invite: boolean,
        owner: { user_id, display_name, joined_at }|null,                       // bila saya anggota
        member: { user_id, display_name, email /*disamarkan*/, joined_at }|null, // bila saya pemilik
        pending_invite: { id, email, created_at, expires_at }|null,             // undangan saya yang menunggu
        invitations: { id, owner_name, created_at, expires_at }[] }              // undangan untuk email saya
Subscription = { user_id, plan, plan_label, cycle, status: "ACTIVE"|"PAST_DUE"|"EXPIRED"|"CANCELLED", entitled,
                 current_period_end: string|null /* null sesaat setelah bayar: menunggu sinkron iam (≤ beberapa detik) */,
                 grace_until, auto_renew, cancel_at_period_end, next_plan, next_cycle, started_at, cancelled_at, ended_at }
Order = { id, kind: "NEW"|"RENEWAL", plan, plan_label, cycle, status: "PENDING"|"PAID"|"EXPIRED"|"VOID",
          list_price, discount, total, dpp, ppn, ppn_pct, period_start, period_end, created_at, paid_at, note, invoice: Invoice|null }
Invoice (lihat §6) dengan purpose "SUBSCRIPTION", provider, checkout_url
```

#### Endpoint pengguna

| Method & Path | Aktor | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/premium/plans` | publik (token opsional) | | `{ enabled, currency:"IDR", prices_include_ppn:true, ppn_pct, yearly_discount_pct, trial_days, grace_days, renewal_reminder_days, student_verify_months, checkout_hours, plans: PlanCard[], eligibility }` — `eligibility` = `null` tanpa token, atau `{ membership: Membership, trial_available, trial: Trial, student: Student, duo_role, can_checkout, checkout_block: {code, detail}\|null }` |
| `GET /v1/premium/me` | ✓ | | `{ membership, trial, student, duo, subscription: Subscription\|null, pending_order: Order\|null, orders: Order[] (≤24) }` |
| `GET /v1/premium/orders` | ✓ | `limit?` (1–100, 50), `before?` (ISO, kursor `created_at`) | `{ data: Order[], next_before: string\|null }` — riwayat tagihan |
| `GET /v1/premium/orders/:orderId/invoice.pdf` (admin: `GET /v1/admin/premium/orders/:orderId/invoice.pdf`, `finance.view`/`billing.manage`) | ✓ pemilik | `lang?` (`id`/`en`; bawaan `Accept-Language`; dibekukan pada render pertama invoice lunas, lalu diabaikan) | `application/pdf` attachment `INV-PRM-YYYYMM-XXXXXXXX.pdf`, `private, no-store`; bukan milik / tak dikenal → 404; rate limit 20/menit |
| `POST /v1/premium/checkout` | ✓ **Idempotency-Key** | `{ plan, cycle }` | **201** `{ scheduled:false, subscription, order, invoice }` pesanan baru · **200** sama bila pesanan menunggu dengan paket & siklus sama masih berlaku (dipakai ulang) · **200** `{ scheduled:true, subscription, order:null, invoice:null }` bila langganan aktif & paket/siklus berbeda (berlaku periode berikut) |
| `POST /v1/premium/cancel` | ✓ | `{ reason? }` | "Hentikan perpanjangan": `{ subscription, pending_order, orders }`. ACTIVE → `auto_renew=false`, akses sampai `current_period_end`, tagihan perpanjangan menunggu dibatalkan, tidak ada pengingat. PAST_DUE (tenggang) → berakhir sekarang (FREE) |
| `POST /v1/premium/resume` | ✓ | | Lanjutkan perpanjangan (hanya selama periode berjalan) |
| `DELETE /v1/premium/scheduled-change` | ✓ | | Batalkan ganti paket terjadwal |
| `POST /v1/premium/trial` | ✓ | | **201** `{ member_type:"INDIVIDUAL", member_until, trial: { days, started_at, ends_at } }` |
| `GET /v1/premium/student` | ✓ | | `Student & { verify_months }` |
| `POST /v1/premium/student` | ✓ | `{ institution (3–120), document: { content_type: "image/jpeg"\|"image/png"\|"application/pdf", data_base64 } }` (≤ 2 MB setelah decode; boleh berawalan `data:…;base64,`) | **201** `Student & { id }` |
| `DELETE /v1/premium/student` | ✓ | | Batalkan pengajuan menunggu (bukti dihapus) → `Student` |
| `GET /v1/premium/duo` | ✓ | | `Duo` |
| `POST /v1/premium/duo/invite` | pemilik Duo aktif | `{ email }` | **201** `Duo`. Mengganti undangan menunggu sebelumnya; berlaku 14 hari; maks 5 undangan/24 jam (429). Email belum terdaftar → email undangan berisi tautan `/premium?duo=<id>` |
| `DELETE /v1/premium/duo/invite` | pemilik | | Batalkan undangan menunggu → `Duo` |
| `POST /v1/premium/duo/invites/:id/accept` | penerima (email akun = email undangan) | | `Duo` — penerima jadi member `DUO` (sumber `DUO`) dengan `member_until` = milik pemilik |
| `POST /v1/premium/duo/invites/:id/decline` | penerima | | `Duo` |
| `DELETE /v1/premium/duo/member` | pemilik | | Cabut anggota → anggota FREE → `Duo` |
| `POST /v1/premium/duo/leave` | anggota | | Keluar dari Duo → FREE → `Duo` |

**Alur bayar (frontend):** `POST /v1/premium/checkout` → `invoice.id` → `POST /v1/finance/invoices/:id/checkout { finish_url? }` → Midtrans `{ provider:"midtrans", redirect_url }` (arahkan ke Snap) atau sandbox `{ provider:"sandbox", simulate }` (dev: `POST /v1/finance/invoices/:id/simulate-pay` **Idempotency-Key**) → kembali → `POST /v1/finance/invoices/:id/sync` → polling `GET /v1/premium/me` sampai `membership.member_type` = paket & `subscription.current_period_end` terisi (biasanya < 3 dtk). `GET /v1/me` juga memuat `premium`, `member_type`, `member_until`, `member_source`. Token akses lama (≤ 15 mnt) masih membawa klaim `premium` lama — refresh token setelah bayar.

**Galat** (RFC 9457; `code` di body bila ada):

| Status | `code` | Kapan |
|---|---|---|
| 400 | — | Idempotency-Key tidak ada; validasi body; mengundang email sendiri; penolakan pelajar tanpa alasan |
| 403 | — | Undangan Duo untuk email lain; bukan pemilik/izin admin |
| 404 | — | Pengajuan/undangan/anggota tidak ada |
| 409 | `PREMIUM_CLOSED` | `subscription.enabled` mati (checkout, masa coba) |
| 409 | `ALREADY_PREMIUM` | Premium tanpa batas dari tim RAVE (checkout); penerima Duo masih Premium sendiri/pemberian admin (terima undangan) |
| 409 | `DUO_MEMBER` | Anggota Duo checkout sendiri — keluar dari Duo dulu |
| 409 | `PLAN_CURRENT` | Paket & siklus sama dengan yang aktif |
| 409 | `TRIAL_UNAVAILABLE` | Masa coba sudah dipakai (akun/email/nomor), pernah berlangganan, sedang Premium, atau `trial_days` = 0 |
| 409 | `DUO_OWNER_REQUIRED` | Undang Duo tanpa paket Duo aktif (anggota Duo tidak bisa mengundang) |
| 409 | — | Langganan tidak aktif (cancel/resume); pengajuan pelajar masih menunggu; Duo penuh; undangan kedaluwarsa/tidak berlaku; akun sudah di Duo lain/pemilik Duo |
| 422 | `STUDENT_VERIFICATION_REQUIRED` | Checkout Pelajar tanpa verifikasi pelajar yang berlaku |
| 422 | — | Harga paket 0; bukti pelajar > 2 MB atau isi tidak sesuai jenisnya |
| 429 | — | Undangan Duo > 5 / 24 jam |
| 502/504 | — | iam tidak terjangkau saat checkout (cek kelayakan) — coba lagi |

#### Back office

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/admin/premium/subscriptions` | `finance.view` / `billing.manage` | `status?` (`ACTIVE\|PAST_DUE\|EXPIRED\|CANCELLED\|ALL`), `plan?` (`INDIVIDUAL\|STUDENT\|DUO\|ALL`), `limit?` (≤300) | `{ summary: { active, past_due, cancel_scheduled, churn_30d, mrr, revenue_30d, by_plan }, data: (Subscription & { display_name, email, paid_orders, lifetime_value, cancel_reason })[] }` |
| `GET /v1/admin/premium/users/:userId` | idem | | `{ user_id, membership, trial, student, duo, subscription, pending_order, orders }` |
| `GET /v1/admin/premium/revenue?period=YYYY-MM` | idem | | `{ period, from, to, cash_dpp, recognized_dpp, orders_overlapping }` — kas DPP dari ledger bulan itu (WIB) & DPP diakui prorata masa yang dibeli; bahan isian "Pendapatan Premium" royalti (perhitungan otomatis tidak berubah) |
| `GET /v1/admin/reports/premium` | Super Admin | | `ServiceReport` — MRR, pelanggan berbayar aktif per paket, anggota Duo, masa coba aktif, konversi coba → bayar (%), tenggang, churn 30 hari, antrean pelajar; seri pendapatan DPP harian |
| `GET /v1/admin/premium/student-verifications` | `membership.verify` | `status?` (default `PENDING`; `APPROVED\|REJECTED\|CANCELLED\|REVOKED\|ALL`) | `{ data: { id, user_id, display_name, email, status, institution, document_type, document_size, has_document, reason, valid_until, decided_by, decided_at, created_at }[] }` |
| `GET /v1/admin/premium/student-verifications/:id/document` | `membership.verify` | | Berkas biner (`image/*` / `application/pdf`, `Cache-Control: private, no-store`); tiap pembukaan tercatat di audit log. **410** bila bukti sudah dihapus |
| `POST /v1/admin/premium/student-verifications/:id/decision` | `membership.verify` | `{ approve: boolean, reason? }` (tolak: alasan ≥ 5) | `{ id, user_id, status, institution, reason, valid_until, decided_at }`. Admin tidak memutuskan pengajuan sendiri (403). Bukti dihapus saat diputuskan |
| `POST /v1/admin/premium/student-verifications/users/:id/revoke` | `membership.verify` | `{ reason }` | `Student` — cabut verifikasi berlaku (paket berjalan tetap sampai akhir periode; perpanjangan Pelajar ditahan) |
| `PATCH /v1/admin/iam/users/:id` `{ member_type, member_until, reason }` | Super Admin | | Pemberian manual tetap seperti sebelumnya; kini `member_source = ADMIN`. Bila pengguna punya langganan berbayar aktif → finance menghentikannya (`CANCELLED`, tagihan menunggu dibatalkan); pemberian manual pada pemilik Duo diikuti anggota; pada anggota Duo → keluar dari Duo |

Izin baru: **`membership.verify`** (area Pengguna) — Super Admin otomatis; peran lain lewat Peran & Akses.

#### Aturan

- **Harga & pajak.** Harga termasuk PPN. DPP = round(total × 100 / (100 + PPN)), PPN = total − DPP (integer, selalu seimbang). DPP/PPN/tarif dibekukan di pesanan & `invoice.metadata`.
- **Satu pesanan menunggu per pengguna** (unique index); checkout baru membatalkan yang lama (`VOID`, invoice `EXPIRED`). Tagihan yang sudah dibatalkan/diganti/lunas lalu tetap dibayar → **dana dikembalikan penuh** (refund otomatis), masa member tidak berubah. Checkout baru yang lewat batas bayar tetap diterapkan bila pengguna belum berlangganan dan tidak ada pesanan lain.
- **Masa member** dihitung iam saat lunas: mulai = max(sekarang, akhir masa berbayar/pemberian yang masih berjalan) — sisa masa coba/periode/pemberian admin tidak hangus; dalam masa tenggang mulai sekarang (hari tenggang bukan masa gratis); Premium tanpa batas tidak diubah (checkout ditolak).
- **Ganti paket/siklus saat aktif = berlaku di periode berikutnya** (tanpa prorata/refund): `next_plan/next_cycle`, tagihan perpanjangan memakai paket baru. Memilih paket berikutnya juga mengaktifkan lagi perpanjangan. Upgrade ke Duo berlaku setelah periode berjalan berakhir.
- **Perpanjangan.** Job finance `premium-lifecycle` (tiap menit): `renewal_reminder_days` sebelum akhir periode → pesanan `RENEWAL` + invoice (batas bayar = akhir periode + `grace_days`) + `finance.premium.renewal_due` (notifikasi in-app + email). Belum dibayar saat periode berakhir → `PAST_DUE`, `finance.premium.grace` → iam memperpanjang akses sampai akhir tenggang. Lewat tenggang → `EXPIRED`, `finance.premium.ended` → iam menurunkan ke FREE. Tanpa perpanjangan (dihentikan) → berakhir tepat di akhir periode tanpa tenggang.
- **Pelajar.** Checkout Pelajar wajib verifikasi berlaku. Perpanjangan Pelajar saat verifikasi tidak berlaku sampai awal periode berikut → **tagihan ditahan** (bukan dialihkan ke harga Individu) + `finance.premium.renewal_held` (notifikasi sekali per periode); setelah verifikasi ulang disetujui, tagihan terbit di putaran job berikutnya. Tanpa verifikasi ulang → tenggang → berakhir. Pengguna bisa menjadwalkan Individu kapan saja.
- **Duo.** Pemilik (paket DUO aktif, bukan anggota) mengundang 1 email. Satu akun hanya di satu Duo. Masa anggota = masa pemilik (ikut perpanjangan & tenggang). Pemilik turun ke FREE / ganti paket / dicabut admin / hapus akun → anggota FREE. Penerima yang sedang masa coba boleh menerima (masa coba diganti); yang masih Premium sendiri ditolak.
- **Masa coba.** Paket Individu, `trial_days` hari, sekali per akun; sidik HMAC email/nomor disimpan tanpa id akun dan tidak dihapus saat akun dihapus → tidak berulang lewat daftar ulang. Tidak tersedia bagi yang pernah membayar. Berakhir alami (job `member-expiry`).
- **Data pribadi pelajar.** Bukti terenkripsi AES-256-GCM (kunci KYC), hanya dibuka admin `membership.verify` (teraudit), dihapus saat diputuskan/dibatalkan/akun dihapus; pengajuan tak ditinjau 30 hari dibatalkan otomatis (job iam `premium-housekeeping`).
- **Royalti (diterapkan, v0.5+).** `computePeriod` kini memakai **DPP pesanan Premium lunas** (`premium_orders`, prorata hari masa yang dibeli; tahunan tersebar) per akun sebagai pendapatan Premium — historis, tidak bergantung keanggotaan saat dihitung. Duo dibagi 50/50 pemilik–anggota selama tautan aktif (iam `GET /internal/royalty/duo?from&to` → `owner_id, member_id, accepted_at, ended_at`). Masa coba/pemberian manual tidak menghasilkan pendapatan (tanpa pesanan). Bila periode tidak punya pesanan lunas (dev/seed) → jatuh ke estimasi lama dari `/internal/royalty/premium` dan periode ditandai `revenue.source = "estimate"` + anomali `PREMIUM_ESTIMATED`. Angka manual `premium_revenue_idr` tetap boleh menimpa; selisih > 2% dari DPP tagihan → anomali `PREMIUM_OVERRIDE_DIFF`.
- **Ledger.** Lunas: `D asset:escrow_bank:<mitra>` total · `C revenue:subscription:premium` DPP · `C liability:tax:ppn_out` PPN (idempoten per event webhook). Dikembalikan: `D asset:escrow_bank` · `C liability:refund:<pembayar>` lalu antrean refund.

#### Event

| Topik | Payload | Konsumen |
|---|---|---|
| `finance.premium.paid` | `{ orderId, invoiceId, userId, plan, cycle, kind: "NEW"\|"RENEWAL", amount }` | iam (perpanjang masa, idempoten per `orderId`) |
| `finance.premium.renewal_due` | `{ userId, orderId, invoiceId, plan, cycle, amount, dueAt, periodEnd }` | notification ("Tagihan perpanjangan RAVE Premium …", email) |
| `finance.premium.renewal_held` | `{ userId, plan, periodEnd, reason: "STUDENT_VERIFICATION" }` | notification ("Verifikasi ulang status pelajar") |
| `finance.premium.grace` | `{ userId, periodEnd, graceUntil }` | iam (akses s.d. `graceUntil`, hanya untuk periode yang sama) |
| `finance.premium.ended` | `{ userId, reason: "EXPIRED"\|"CANCELLED", periodEnd }` | iam (FREE bila sumber SUBSCRIPTION & masa berbayar habis) |
| `iam.user.member_changed` (aditif) | `+ reason: SUBSCRIPTION\|TRIAL\|GRACE\|ENDED\|DUO_JOINED\|DUO_SYNC\|DUO_ENDED`, `source`, `paidUntil`, `periodStart?`, `orderId?` | playback (cabut lisensi offline saat tidak aktif), finance (cermin akhir periode; `ADMIN` → hentikan langganan berbayar), notification |
| `iam.premium.duo_invited` | `{ inviteId, ownerId, ownerName, inviteeUserId\|null, expiresAt }` | notification (penerima terdaftar) |
| `iam.premium.duo_changed` | `{ inviteId, ownerId, memberId, status: ACCEPTED\|DECLINED\|REVOKED\|LEFT\|ENDED, memberName? }` | notification (pemilik) |
| `iam.premium.student_decided` | `{ verificationId, userId, outcome: APPROVED\|REJECTED, reason, validUntil }` | notification |

**State machine** — Pesanan: `PENDING → PAID` (lunas) · `PENDING → VOID` (diganti checkout/jadwal, dihentikan, diambil alih admin, akun dihapus) · `PENDING → EXPIRED` (checkout lewat batas bayar; perpanjangan saat langganan berakhir → VOID) · `EXPIRED(NEW) → PENDING → PAID` (dibayar terlambat, belum berlangganan). Langganan: `(baru) → ACTIVE` (lunas) · `ACTIVE → PAST_DUE` (periode lewat, perpanjangan aktif, belum bayar) · `PAST_DUE → ACTIVE` (perpanjangan/checkout lunas) · `PAST_DUE → EXPIRED` (tenggang lewat) · `ACTIVE → EXPIRED` (periode lewat, perpanjangan dihentikan) · `PAST_DUE → CANCELLED` (dihentikan saat tenggang) · `ACTIVE|PAST_DUE → CANCELLED` (pemberian manual admin, akun dihapus) · `EXPIRED|CANCELLED → ACTIVE` (checkout baru lunas).

## 7. Ticketing (REQ-EVT-01, REQ-TIX-01..05)

| Method & Path | Aktor | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/ticketing/events` | publik | `city?, artist_id?, from?, q?` | `{ data: EventSummary[] }` |
| `GET /v1/ticketing/events/:idOrSlug` | publik | | `EventDetail` |
| `GET /v1/ticketing/orgs/:orgId/events` | promotor | | `{ data: (EventSummary & { sold, revenue, checked_in })[] }` |
| `POST /v1/ticketing/events` | promotor | `{ org_id, booking_id?, title, description, city, venue_name, venue_address, starts_at, ends_at, poster_url?, maps_url?, artist_ids, rules?, ticket_types: { name, price, quota, max_per_account, sale_starts_at?, sale_ends_at?, presale?: bool }[] }` | `EventDetail` (DRAFT) |
| `PATCH /v1/ticketing/events/:id` | promotor | subset body `POST` tanpa `org_id`; `ticket_types` hanya saat DRAFT (diganti seluruhnya) | `EventDetail` |
| `POST /v1/ticketing/events/:id/publish` | promotor | | `EventDetail` (PUBLISHED, event `ticketing.event.published`) |
| `GET /v1/ticketing/events/:id/lineup` | promotor | | `{ approved: uuid[], requests: { artist_id, name, status: PENDING\|DECLINED, requested_at, decided_at, note }[] }` — status persetujuan artis (B3b) |
| `GET /v1/ticketing/lineup-requests` | artis/manajemen | | `{ data: { event_id, artist_id, artist_name, title, slug, city, venue_name, starts_at, event_status }[] }` — permintaan PENDING untuk artis yang dikelola |
| `POST /v1/ticketing/events/:id/lineup/:artistId/approve` | pengelola artis | | `{ status: 'APPROVED' }` — artis masuk `artist_ids`; bila event PUBLISHED → event `ticketing.event.artist_approved` (notifikasi follower) |
| `POST /v1/ticketing/events/:id/lineup/:artistId/decline` | pengelola artis | `{ note? }` | `{ status: 'DECLINED' }` |

> **Poster, tautan peta, jendela penjualan (event form):** `poster_url` = URL `https` eksternal ATAU path unggahan platform `/v1/catalog/media/<nama>` (tanpa query/fragment/traversal; selain itu `400` path `poster_url`). Untuk path platform, ticketing memeriksa catalog (`GET /internal/uploads/by-name/:name`): berkas harus ada, `completed`, `purpose = 'event'`, dan `org_id` = org promotor event atau pengunggah = pengguna yang sama; gagal → `422` `{ code: POSTER_NOT_FOUND | POSTER_INCOMPLETE | POSTER_WRONG_PURPOSE | POSTER_FORBIDDEN, errors: [{ path: "poster_url", message }] }` (catalog tak terjangkau → `502`). Pada `PATCH`, hanya poster yang berubah diverifikasi; `null` menghapus. `maps_url` (opsional, `string|null`, maks 500; `""` → `null`): `https` saja, host `google.com`/`www.google.com`/`goo.gl` (path diawali `/maps`), `maps.google.com`, `maps.app.goo.gl`; selain itu `400` path `maps_url`. `EventSummary` & `EventDetail` memuat `maps_url: string|null`. Jendela penjualan: `ticket_types[n].sale_ends_at` tidak boleh setelah `starts_at` event → `422` `{ code: SALE_AFTER_EVENT_START, errors: [{ path: "ticket_types.<n>.sale_ends_at", message }] }` (pada `PATCH` event DRAFT yang mengubah `starts_at` tanpa mengirim kategori, kategori yang ada ikut diperiksa; event PUBLISHED tidak diblok). Internal: `GET /internal/media/references` (service token) → `{ files: string[] }` nama berkas poster platform yang dipakai event berstatus apa pun; dipakai penyapu file yatim storage platform.

> **Ruang tunggu (#36 tahap B, ADR-0005):** `EventDetail.waiting_room_active: boolean` (publik; aturan saat ini: saklar `ticketing.waiting_room_enabled` hidup DAN mode `on` atau mode `auto` dengan total kuota ≥ `ticketing.waiting_room_quota_threshold`). `EventDetail.waiting_room: 'auto'|'on'|'off'` hanya untuk admin & anggota org event. Bila aktif, `POST /v1/ticketing/orders` oleh akun yang belum diizinkan (atau izinnya kedaluwarsa) → `409 problem+json` `{ code: "WAITING_ROOM", queue_url: "/v1/ticketing/events/<id>/queue", detail }` (detail mengikuti `Accept-Language`). Replay `Idempotency-Key` yang sama & order lanjutan selalu lolos; order gratis ikut gerbang. Urutan: bergabung sebelum penjualan dibuka → diacak, sesudahnya FIFO; semua yang awal mendahului yang sesudah buka.

> **Persetujuan line-up (B3b, #12):** `artist_ids` pada `POST`/`PATCH` event adalah daftar yang *diminta*. Artis yang dikelola pembuat langsung masuk; selebihnya `PENDING` sampai artis/manajemen menyetujui (event `ticketing.event.artist_requested` → notifikasi ke pengelola artis). `EventDetail.artists`, filter `artist_id`, dan notifikasi follower hanya memuat artis yang **sudah menyetujui**. Menghapus artis dari daftar membatalkan permintaannya; menambahkan kembali setelah ditolak = permintaan baru. Event yang sudah ada sebelum migrasi `007_artist_consent` menganggap line-up-nya sudah disetujui.
| `POST /v1/ticketing/orders` | ✓ **Idempotency-Key** | `{ event_id, items: { ticket_type_id, quantity }[] }` | `{ order: Order, invoice: Invoice \| null }` — kuota ditahan 10 menit, atomik (tanpa oversell). Order **gratis** (total Rp 0): `order.status = "PAID"`, tiket langsung terbit, `invoice: null` (tanpa pembayaran) |
| `GET /v1/ticketing/orders/:id` | pemilik / izin `finance.view` | | `Order` |
| `POST /v1/ticketing/events/:id/queue` | ✓ | | `QueueState` — gabung antrean ruang tunggu, idempoten per akun (akun ditangguhkan 403; event tak dikenal 404; event bukan PUBLISHED → 404; event sudah dimulai → 422; ruang tunggu tak aktif → `status: 'inactive'` tanpa baris). Bucket rate limit `tix` |
| `GET /v1/ticketing/events/:id/queue` | ✓ | | `QueueState { status: 'waiting'\|'admitted'\|'expired'\|'sold_out'\|'inactive'\|'not_joined', position: number\|null, retry_after_s: number, admitted_until: ISO\|null }` — `position` persis ≤ 1.000, di atasnya estimasi (kelipatan 100); poll tiap `retry_after_s` (5–30 dtk; ≥ 15 bila posisi > 5.000). Event bukan PUBLISHED → 404. Bucket umum |
| `GET /v1/admin/ticketing/events` | admin (`ticketing.manage`) | `q?, scope?: 'upcoming'\|'all' (bawaan upcoming = PUBLISHED & belum lewat), limit? (1–100, bawaan 20), cursor?` | `{ data: { id, slug, title, org_id, starts_at, status, total_quota, sold, reserved, waiting_room, waiting_room_active, queue_waiting }[], next_cursor }` — urut `starts_at` terdekat; `queue_waiting` = entri belum diizinkan. Nama penyelenggara tidak tersedia di ticketing (hanya `org_id`) |
| `PATCH /v1/admin/ticketing/events/:id/waiting-room` | admin (`ticketing.manage`) | `{ mode: 'auto'\|'on'\|'off', note? }` | `{ waiting_room, waiting_room_active }`; audit `event.waiting_room.set`. 403 untuk peran lain |
| `GET /v1/ticketing/tickets/mine` | ✓ | | `{ data: Ticket[] }` |
| `GET /v1/ticketing/tickets/:id/qr` | pemilik | | `{ payload: "RAVE1.<ticket_id>.<code>", expires_in }` (berputar 15 dtk) |
| `POST /v1/ticketing/checkin` | anggota org promotor | `{ event_id, payload, gate }` | `{ ok: bool, reason?: "INVALID"\|"DUPLICATE"\|"WRONG_EVENT"\|"EXPIRED_CODE", ticket? }` |
| `GET /v1/ticketing/events/:id/checkin-stats` | promotor | | `{ sold, checked_in, by_gate: { gate, count }[] }` |
| `POST /v1/ticketing/events/:id/cancel` | OWNER/ADMIN org promotor, admin | `{ reason }` (min. 10 karakter) | `EventDetail & { refunds: { requested, queued, sla_days } }` — event `CANCELLED`, reservasi berjalan dihentikan, semua order PAID direfund penuh termasuk biaya layanan (sisa diteruskan job `refund-cancelled-events`) |
| `GET /v1/ticketing/orders/:id/refund` | pemilik | | `RefundQuote { eligible, reason, pct, refund_fee, amount, deadline, message }` |
| `POST /v1/ticketing/orders/:id/refund` | pemilik | | `Order` (`REFUNDED`, `refund.status = PENDING`) atau `409` dengan alasan ketidaklayakan |
| `GET /v1/admin/ticketing/refunds` | admin | `status?: PENDING\|COMPLETED\|FAILED\|REVIEW` | `{ data: AdminRefundRow[], counts }` |
| `POST /v1/admin/ticketing/orders/:id/refund` | admin | `{ pct: 0–100, refund_fee: bool, note }` | `Order` — untuk order PAID atau pembayaran terlambat berstatus `REVIEW` |

**Refund tiket (REQ-TIX-05).** Kebijakan dari pengaturan `refund.*`:
- **Event dibatalkan:** refund 100% + biaya layanan, otomatis.
- **Jadwal/venue berubah** (`PATCH` mengubah `starts_at`, `city`, atau `venue_name` setelah publish): pemegang tiket dikabari (`ticketing.event.rescheduled`) dan berhak refund 100% + biaya layanan selama `refund.reschedule_opt_out_days`.
- **Permintaan pembeli:** hanya bila `refund.buyer_request_enabled`, sampai H-`refund.buyer_deadline_days`, sebesar `refund.buyer_refund_pct`% tanpa biaya layanan; sisanya tetap di escrow event milik promotor.
- **Pembayaran terlambat** (reservasi habis & kuota penuh, atau event sudah batal/selesai): refund penuh otomatis; bila `refund.late_payment_auto_refund` mati → `REVIEW` untuk diputus admin.
- **Alur:** ticketing membatalkan tiket & mengembalikan kuota → `ticketing.order.refund_requested` → finance mencatat refund `REQUESTED` (idempoten per invoice, tabel `refunds`) dengan jurnal akrual D `liability:escrow:event:<id>` (+ D `revenue:service_fee:ticket`), K `liability:refund:<pembeli>` → job `refund-dispatch` mengirim ke penyedia pembayaran (adapter `PAYMENT_PROVIDER`, idempotency key = id refund; gagal sementara dicoba ulang dengan backoff, maks. 6×) → `PENDING` → webhook penyedia menetapkan hasil akhir: `COMPLETED` (jurnal D `liability:refund:<pembeli>`, K `asset:escrow_bank`, event `finance.refund.completed`) atau `FAILED` (utang ke pembeli tetap tercatat, event `finance.refund.failed`).
- **Webhook refund** (`POST /v1/webhooks/pg/:provider`, tanda tangan sama dengan pembayaran): `{ event_id, refund_ref, status: "COMPLETED"|"FAILED", failure_reason? }`. Dedupe per `event_id`; refund yang sudah final tidak berubah oleh webhook susulan. Sandbox: dikonfirmasi otomatis oleh job `refund-sandbox-settle` lewat jalur verifikasi yang sama.

| Endpoint | Auth | Body / query | Response |
|---|---|---|---|
| `GET /v1/admin/finance/refunds` | admin | `status?`, `reference_id?` | `{ data: Refund[] }` (status, provider, provider_ref, attempts, error, settled_by, manual_ref) |
| `POST /v1/admin/finance/refunds/:referenceId/retry` | admin | | `Refund` — `FAILED` → `REQUESTED` (dikirim ulang ke penyedia) |
| `POST /v1/admin/finance/refunds/:referenceId/complete-manual` | admin | `{ transfer_ref, note }` | `Refund` `COMPLETED` (`settled_by: manual:<admin>`) — bila dana dikembalikan lewat transfer bank manual |

**Order dua fase** (`POST /v1/ticketing/orders`, kontrak klien tetap): (1) transaksi pendek memvalidasi & mereservasi kuota → order `RESERVED` (`invoice_id` belum terisi), (2) invoice dibuat di finance **di luar transaksi** (idempoten per `TICKET_ORDER` + `reference_id = order.id`), (3) transaksi pendek menempelkan `invoice_id` dan menyimpan respons. Retry dengan `Idempotency-Key` sama memutar ulang respons `201` yang sama (`Idempotent-Replayed: true`) atau melanjutkan order yang sama — tidak pernah reservasi ganda. Finance gagal/timeout → reservasi dilepas (order `CANCELLED`) dan klien menerima `503` (atau `502` bila finance menolak) dengan `order_id`; retry dengan key sama membuat order baru. Order yatim (proses mati di antara fase) dipulihkan job reservasi: invoice dicoba ulang setelah ±60 dtk, dilepas (`EXPIRED`) bila tetap gagal.

**Order gratis** (semua kategori yang dipesan berharga Rp 0): fase 1 langsung mengubah reservasi menjadi terjual, menerbitkan tiket, menandai order `PAID`, menerbitkan `ticketing.order.paid` (`amount: 0`), dan menyimpan respons idempoten — tanpa invoice, payment gateway, atau jurnal ledger (tidak ada uang berpindah). Kuota dan `max_per_account` berlaku sama seperti berbayar. Refund/pembatalan event untuk order gratis selesai lokal (`refund.status = COMPLETED`, `amount = 0`, tiket dibatalkan, kuota kembali) tanpa `ticketing.order.refund_requested`. Order campuran (ada kategori berbayar) tetap lewat alur dua fase.

```ts
EventSummary = { id, slug, title, poster_url, city, venue_name, starts_at, min_price, status, artists: { id, name }[] }
EventDetail = EventSummary & { description, venue_address, ends_at, rules, org_id, booking_id,
  ticket_types: { id, name, price, quota, remaining, max_per_account, sale_starts_at, presale }[] }
Order = { id, event_id, status: "RESERVED"|"PAID"|"EXPIRED"|"CANCELLED", total, reserved_until, invoice_id,
          items: { ticket_type_id, name, quantity, price }[] }
Ticket = { id, event: EventSummary, type_name, status: "VALID"|"CHECKED_IN"|"REFUNDED", holder_name, checked_in_at }
```

## 8. Notification (REQ-NTF-01)

`GET /v1/notifications?unread=` → `{ data: { id, category, title, body, link, read_at, created_at }[] }` — `title`/`body` dirender sesuai header `Accept-Language` (`en*` → Inggris, selain itu/tanpa header → Indonesia); notifikasi lama tanpa template tetap berbahasa Indonesia (#69) · `GET /v1/notifications/unread-count` · `POST /v1/notifications/:id/read` · `POST /v1/notifications/read-all` · `GET|PUT /v1/notifications/preferences`.

### 8.1 Integrasi WhatsApp (Super Admin → Integrasi → WhatsApp)

Kind integrasi `whatsapp` (selain `email`, `payment`, `social`) memakai endpoint `/v1/admin/platform/integrations/:kind` yang sama (§9). Provider: `meta` (WhatsApp Cloud API), `webhook` (BSP/relay sendiri; JSON bertanda tangan HMAC `x-rave-timestamp`/`x-rave-signature`), `log` (hanya dev). **Konfigurasi dasbor menang atas env** (`WHATSAPP_PROVIDER`, `WA_*`); tanpa baris dasbor → env. Perubahan berlaku ≤ ±15 detik tanpa restart (cache `getIntegration`).

| Field (`config`, non-rahasia) | Keterangan |
|---|---|
| `WA_PHONE_NUMBER_ID` (wajib), `WA_WABA_ID` | angka; WABA dipakai uji koneksi untuk memeriksa templat |
| `WA_OTP_TEMPLATE` (bawaan `rave_otp`), `WA_TEMPLATE_LANG` (`id`/`en`/`en_US`), `WA_TEMPLATE_LANG_EN` | templat Authentication; kode bahasa khusus pengguna berlocale Inggris (opsional) |
| `WA_NOTIFY_TEMPLATE` | opsional; templat Utility 3 variabel (judul, isi, tautan) untuk notifikasi. Tanpa ini notifikasi dikirim sebagai pesan bebas (hanya sah di jendela 24 jam Meta) |
| `WHATSAPP_WEBHOOK_URL` | provider `webhook`; `https://` (http hanya localhost) |

Rahasia (`secrets`, terenkripsi AES-256-GCM; respons `••••1234` hanya bila rahasia ≥ 16 karakter, selain itu `••••`): `WA_ACCESS_TOKEN` (wajib meta), `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, `WHATSAPP_WEBHOOK_SECRET`. Setiap ubah/reset/uji tercatat di `integration_history` + audit (`integration.update|reset|test|test_send`), tanpa nilai rahasia.

`GET /v1/admin/platform/integrations` → menambah `whatsapp_webhook_url` (= `<PUBLIC_WEB_URL>/v1/webhooks/whatsapp`).

`POST /v1/admin/platform/integrations/whatsapp/test` (Super Admin; konfigurasi harus tersimpan di dasbor) — body `{ to?: string, mode?: "template"|"text" }`:
- tanpa `to`, provider `meta` → **uji koneksi** (tanpa mengirim pesan): membaca nomor pengirim dari Graph API (nama tampilan, quality rating, status) dan, bila `WA_WABA_ID` terisi, memastikan templat OTP berstatus `APPROVED` per bahasa. Respons `{ ok, message, message_en }` (multi-baris). 401 token ditolak · 403 izin/aset kurang · 404 ID nomor/WABA salah dibedakan; token tidak pernah muncul di pesan. Provider `webhook` tanpa `to` → 400.
- dengan `to` (08xx/+62…) → **kirim pesan uji**: `mode=template` (bawaan) mengirim templat OTP dengan kode `000000`; `text` pesan bebas. Nomor tak valid → 400; batas **tersimpan di DB** (`platform.wa_test_sends`, tahan restart/instance; tujuan di-hash): 5 pesan / 10 menit / admin, **2 / jam / nomor tujuan**, 20 / jam global → `429`. Isi pesan uji selalu teks/templat tetap bawaan RAVE (tidak ada teks bebas dari admin). Uji koneksi (tanpa `to`): 10 / 10 menit / admin. Nomor termasking di respons & audit.

`GET /v1/admin/platform/integrations/whatsapp/delivery` → `{ last_24h: { sent?, delivered?, read?, failed? }, last_event_at }` (`unavailable: true` bila notification tak terjangkau).

**Webhook masuk Meta (publik, melalui gateway → notification)**
| Endpoint | Perilaku |
|---|---|
| `GET /v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…` | `200 text/plain` = challenge bila token cocok (timing-safe) dan provider `meta`; selain itu `403`. Tiap parameter harus string tunggal (parameter ganda → 403) dan challenge `^[\w.-]{1,200}$` |
| `POST /v1/webhooks/whatsapp` | header `X-Hub-Signature-256: sha256=<HMAC-SHA256(app secret, body mentah)>` wajib; tanpa/salah/app secret kosong → `401` (satu pesan untuk semua sebab). Sah → `200 { ok, processed }`. Hanya `statuses[]` (sent/delivered/read/failed) yang dibaca; pesan masuk pengguna diabaikan |

Status disimpan di `notify.wa_message_status` (satu baris per `wamid`, pembaruan monoton `sent < failed < delivered < read` → replay/urutan terbalik idempoten; tanpa isi pesan/OTP; nomor termasking; retensi 30 hari). `failed` asinkron juga menandai baris `deliveries` (`provider='meta'`, `provider_ref=wamid`, status `SENT`) menjadi `FAILED`. Rate limit gateway kelas `wa`: 600/menit/IP.

**Relay webhook (BSP/email).** `WHATSAPP_WEBHOOK_SECRET` / `MESSAGING_WEBHOOK_SECRET` kini **wajib eksplisit** (tidak lagi jatuh ke `INTERNAL_SERVICE_SECRET`; tanpa secret kirim = galat permanen). Di produksi (`NODE_ENV` bukan development) URL relay yang host-nya loopback, jaringan privat, link-local, metadata cloud, atau nama internal (`.internal`, `.local`, tanpa titik) ditolak `400` saat disimpan, dan saat kirim nama host di-resolve ulang (alamat privat → galat permanen). Di development tidak dibatasi.

**PDP.** Deretan digit mirip nomor (8–15 digit) pada pesan galat Graph, judul galat status, `deliveries.last_error`, log worker, dan hasil uji dasbor disamarkan (4 digit terakhir).

**Perilaku pengirim.** Nomor dinormalisasi E.164 (`08xx` → `+628xx`; panjang di luar 8–15 digit = galat permanen tanpa panggilan jaringan). Galat Graph `429`, `5xx`, dan kode laju (`4`, `17`, `80007`, `130429`, `131056`) = sementara (worker notifikasi mengulang dengan backoff, maks. 5×); `131026` (nomor tak punya WhatsApp), `401/403`, dan 4xx lain = permanen. OTP tidak diulang otomatis (pengguna meminta ulang; batas `security.otp_*` tetap) dan **tidak ada fallback email baru** — gagal kirim = `502/503` seperti sebelumnya. Preferensi kanal & jam tenang notifikasi (#24) tetap berlaku; kategori `system` dan OTP langsung.

### 8.2 Integrasi Penyimpanan S3 (Super Admin → Integrasi → Penyimpanan)

Kind `storage` memakai `/v1/admin/platform/integrations/:kind` (§9). Provider `local` (disk server, bawaan) dan `s3` (S3-compatible). Field `s3` (kunci = nama env): `S3_ENDPOINT` (url, wajib), `S3_BUCKET` (wajib), `S3_REGION` (bawaan `auto`), `S3_ACCESS_KEY_ID` (wajib), `S3_SECRET_ACCESS_KEY` (secret, wajib; respons hanya menampilkan 4 karakter terakhir `••••1234` bila panjangnya ≥ 16, selain itu `••••` saja), `S3_PUBLIC_ENDPOINT`, `S3_PATH_STYLE` (`1`|`0`, bawaan `1`), `S3_PRESIGN_TTL_S` (60–3600, bawaan 900). `PUT`/`DELETE` wajib `reason` (≥ 5 karakter). Produksi: https + host publik, selain itu 400.

Elemen `data[]` (GET) dan respons PUT/DELETE untuk `kind: "storage"` menambah (aditif) objek `storage`:
`{ applies: "after_restart", services: ["catalog","finance"], configured_driver: "local"|"s3", active: { catalog: S|null, finance: S|null }, pending_restart: boolean|null, transition: "local_to_s3"|"s3_to_local"|"s3_changed"|null, checklist: [{ id, text, text_en }] }`
dengan `S = { service, driver, source: "dashboard"|"env", fallback_reason?: "platform_unreachable", bucket?, endpoint_host?, region?, path_style?, started_at }`. `pending_restart: true` = tersimpan tapi belum aktif; `null` = tak bisa dipastikan (service tak terjangkau). Perubahan berlaku setelah restart catalog + finance; migrasi berkas tidak otomatis (lihat `checklist`).

`POST /v1/admin/platform/integrations/storage/test` (konfigurasi harus tersimpan) → `{ ok, failed_step: "put"|"head"|"get"|"delete"|"presign"|null, steps: [{ step, ok, ms, message, message_en }], message, message_en }`. Pesan tidak memuat kunci/host.

## Akun demo (seed, NODE_ENV=development)

| Email | Peran | Catatan |
|---|---|---|
| `fan@rave.id` | fan | onboarded, kota Bandung |
| `artis@rave.id` | artist | OWNER org artis **Senja Kolektif** |
| `manajer@rave.id` | manager | OWNER **Nada Manajemen**, mengelola Senja Kolektif |
| `promotor@rave.id` | promotor | OWNER **Pensi Nusantara** (KYC terverifikasi) |
| `admin@rave.id` | admin (admin_role OPS) | back office |
| `superadmin@rave.id` | admin + superadmin (admin_role SUPER_ADMIN) | back office + panel Platform (§9) |

Login: `POST /v1/auth/otp` → pakai `dev_code` dari respons → `POST /v1/auth/token`.

## 9. Platform — Super Admin (REQ-ADM-01, BRD §12.3 "Konfigurasi Kebijakan", §9 durabilitas)

Service `platform` (port **4009**, schema `platform`). Gateway: `/v1/platform` dan `/v1/admin/platform` → platform.
Peran: klaim JWT `roles` memuat `superadmin` (dan `admin`) untuk Super Admin; `admin_role` ∈ `SUPER_ADMIN|OPS|CONTENT_QC|FINANCE|LEGAL|SUPPORT|EDITORIAL`.
Seluruh `/v1/admin/platform/*` (baca maupun tulis; kecuali `/v1/admin/platform/news*` yang memakai izin `news.publish`) dan `GET /v1/admin/iam/admins` **khusus Super Admin** (`requireSuperAdmin`); admin lain mendapat `403`. Semua perubahan tercatat di audit log.

**Peran & Akses (izin back office).** Endpoint back office lain dijaga `requirePermission(<izin>)` (service-kit). Matriks peran → izin disimpan sebagai pengaturan `access.role.<PERAN>` (grup `access`, daftar dengan pilihan tetap) sehingga berlaku seketika tanpa login ulang; Super Admin selalu memegang semua izin, akun non-admin tidak memegang izin apa pun. `GET /v1/me` mengembalikan `admin_permissions` (izin efektif) untuk menu web.

Admin **membaca** data milik orang lain lewat endpoint pengguna juga per izin (`staffCan`), bukan sekadar peran `admin`: booking & kontrak `dispute.resolve`; order tiket `finance.view`; event org & draf `ticketing.manage`; org & analitik artis `users.view`. Playlist privat hanya untuk pemiliknya.

| Izin | Endpoint | Default peran |
|---|---|---|
| `qc.review` | `/v1/admin/qc/*` | OPS, Content QC, Legal |
| `live.moderate` | `/v1/admin/live/*` | OPS, Content QC, Editorial |
| `ads.review` | `POST /v1/admin/ads/campaigns/:id/review` (+ baca area iklan) | OPS, Content QC |
| `ads.manage` | buat/ubah/ajukan/hapus kampanye, simulator (+ baca area iklan) | OPS, Editorial |
| `kyc.review` | `/v1/admin/iam/kyc*` | OPS, Finance, Legal |
| `dispute.resolve` | `/v1/admin/disputes*` | OPS, Legal |
| `ticketing.manage` | `/v1/admin/ticketing/events*` (daftar event + mode ruang tunggu) | OPS (Super Admin selalu) |
| `finance.view` | `GET /v1/admin/finance/*`, `GET /v1/admin/ticketing/refunds` | OPS, Finance, Support |
| `finance.refund` | `POST /v1/admin/finance/refunds/*`, `POST /v1/admin/ticketing/orders/:id/refund` | Finance |
| `users.view` | `GET /v1/admin/iam/users` | OPS, Support |
| `audit.view` | `GET /v1/admin/iam/audit-logs` | OPS, Legal |
| `news.publish` | `/v1/admin/platform/news*`, unggah `purpose: news` | Editorial |

Registri pengaturan = `packages/domain/src/settings.ts` (`SETTINGS`, `coerceSetting`). Perubahan dipublikasikan sebagai event `platform.settings.updated { changes, version, byUserId }`; setiap service menerapkannya otomatis (`settings.get()` dari service-kit). Gateway mem-polling `/internal/settings`.

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/platform/config` | publik | | `{ version, settings: { <kunci public>: nilai } }` (banner, maintenance, modul, preview, upload maks) |
| `GET /v1/admin/platform/settings` | R | | `{ version, values: Record<key, value>, meta: Record<key, { updated_by, updated_at }> }` (registri diambil klien dari `@rave/domain/settings`) |
| `PUT /v1/admin/platform/settings` | W | `{ changes: Record<key, value>, reason: string (min 5) }` | sama seperti GET; `400` bila validasi registri gagal (`errors[{path:key,message}]`) |
| `POST /v1/admin/platform/settings/reset` | W | `{ keys: string[], reason }` | kembali ke default |
| `GET /v1/admin/platform/settings/history` | R | `key?`, `keys?` (daftar dipisah koma, divalidasi terhadap katalog setting, maks 100; 400 bila tak dikenal), `limit?` (maks 500) | `{ data: { id, key, old_value, new_value, reason, by_user_id, by_name, created_at }[] }` |
| `POST /v1/admin/platform/branding?slot=logo\|logo_dark\|icon` | W | body biner `image/svg+xml` (≤ 512 KB) atau `image/png` (≤ 2 MB) | `201 { slot, url, content_type, size, width, height, sha256 }` — file belum dipakai sampai `branding.*_url` disimpan lewat `PUT /settings`. `422` bila SVG berisi skrip/`on*`/`foreignObject`/DOCTYPE/tautan eksternal, PNG rusak/terlalu kecil, atau ikon tidak persegi |
| `GET /v1/platform/branding/:file` | publik | | file logo/ikon; `cache-control: immutable` (nama = hash isi), `x-content-type-options: nosniff`, CSP `default-src 'none'; sandbox` |
| `GET /v1/admin/platform/overview` | R | | `PlatformOverview` |
| `GET /v1/admin/platform/insights/summary` | **Super Admin** (admin terdelegasi 403) | `range=7d\|30d\|90d` (bawaan 30d) | `InsightsSummary` — lihat "Dasbor Super Admin" di bawah |
| `GET /v1/admin/platform/insights/demographics` | **Super Admin** (diaudit) | | `InsightsDemographics` |
| `GET /v1/admin/platform/insights/analytics` | **Super Admin** | `range=7d\|30d\|90d` | `InsightsAnalytics` |
| `GET /v1/admin/platform/storage` | **Super Admin** | | `StorageOverview`. `buckets[]` (aditif): `browsable`, `status: "ok"\|"unreachable"`, plus untuk `invoices`/`contracts`: `driver`, `latest_at`, `bucket`, `prefix`. Kartu `invoices` (statistik dari finance `GET /internal/invoices/stats`; finance tak terjangkau → `status: "unreachable"`, 0 berkas) dan `contracts` (agregat direktori `CONTRACT_DIR`, cache 10 mnt) berisi **dokumen pribadi/hukum**: `browsable: false`, tanpa kuota/`path`/`by_type`; listing/unduh/hapus `buckets/invoices\|contracts/...` → `403`. Hanya agregat — tidak pernah nama berkas/isi. |
> `StorageOverview` memuat (aditif) `s3: S3Usage[]` dan `s3_measuring: boolean`, serta `trend[].s3_used_bytes` (null bila tak ada hitung sukses). `s3` kosong (`[]`) bila driver `local`. Satu entri per bucket aktif (dideduplikasi per endpoint+bucket; `services` = layanan yang memakainya, mis. `["catalog","finance"]`).
> ```json
> { "bucket": "rave-media", "endpoint_host": "s3.dahono.example", "services": ["catalog","finance"],
>   "used_bytes": 3510, "objects": 4,
>   "by_prefix": [{"prefix":"uploads/","bytes":3000,"objects":2},{"prefix":"incoming/","bytes":10,"objects":1},{"prefix":"invoices/","bytes":500,"objects":1},{"prefix":"_rave-probe/","bytes":0,"objects":0},{"prefix":"other","bytes":0,"objects":0}],
>   "quota_bytes": 107374182400, "used_pct": 0.0, "warn_pct": 80, "over_warn": false,
>   "measured_at": "2026-12-21T14:00:00.000Z", "last_ok_at": "2026-12-21T14:00:00.000Z", "duration_ms": 842, "partial": false,
>   "status": "ok" }
> ```
> `status`: `ok` | `list_denied` (kunci belum berizin ListBucket; angka terakhir yang sukses dipertahankan, `error` berisi pesan ID) | `error` (`error` = pesan aman tanpa host/kunci) | `never` (belum pernah dihitung; angka 0). `quota_bytes`/`used_pct` = `null` bila kuota (`storage.s3_quota_gb`) 0 = tidak diketahui; keduanya dihitung dari pengaturan saat dibaca. `partial: true` = batas 5000 halaman (≈5 juta objek) / 10 menit tercapai, angka adalah batas bawah. `by_prefix[].prefix = "other"` menampung objek di luar prefiks yang dipantau. S3 tidak punya API kapasitas: pemakaian = jumlah ukuran objek (ListObjectsV2), dihitung job latar belakang tiap `storage.s3_usage_interval_hours` (bawaan 6), bukan saat request.

| `GET /v1/admin/platform/storage/buckets/:bucket/files` | R | `q?, sort=date\|size\|name, order=desc\|asc, cursor?, limit?` | `{ data: StoredFile[], next_cursor, total_files, total_bytes }` |
| `GET /v1/admin/platform/storage/buckets/:bucket/files/:key/download` | R | | biner (attachment) |
| `DELETE /v1/admin/platform/storage/buckets/:bucket/files/:key` | W | `?force=true` untuk file yang masih direferensikan | `{ deleted: true }` / `409` bila direferensikan |
| `POST /v1/admin/platform/storage/buckets/uploads/orphans/scan` | R | | `{ orphans: StoredFile[], bytes }` (file tak direferensikan katalog) |
| `POST /v1/admin/platform/storage/buckets/uploads/orphans/cleanup` | W **Idempotency-Key** | `{ keys?: string[] }` (kosong = semua orphan) | `{ deleted, bytes_freed }` |
| `POST /v1/admin/platform/storage/s3/usage/refresh` | W (Super Admin) | | `202 { started: true }`. Memicu hitung ulang kapasitas bucket S3 di latar belakang; baca hasilnya di `GET storage` (`s3[].measured_at`, `s3_measuring`). `409` bila driver bukan S3; `429` (+`Retry-After`, `retry_after_s`) bila hitung sedang berjalan atau < 60 dtk sejak percobaan terakhir. Diaudit (`storage.s3.usage.refresh`) |
| `POST /v1/admin/platform/storage/maintenance` | W | `{ action: "prune_bus"\|"prune_idempotency"\|"vacuum_analyze"\|"snapshot", schema? }` | `{ action, result: object, duration_ms }` |
| `GET /v1/admin/platform/backups` | R | | `{ data: Backup[], schedule: { enabled, interval_hours, keep, next_run_at } }` |
| `POST /v1/admin/platform/backups` | W **Idempotency-Key** | `{ note? }` | `Backup` (status RUNNING → COMPLETED/FAILED, async) |
| `GET /v1/admin/platform/backups/:id/download` | W | | `application/gzip` |
| `DELETE /v1/admin/platform/backups/:id` | W | | `{ deleted: true }` |
| `GET /v1/admin/platform/bus` | R | | `{ topics: { topic, events, last_at }[], consumers: { group, topic, last_seq, head_seq, lag }[], dead_letters: DeadLetter[] }` |
| `POST /v1/admin/platform/bus/dead-letters/retry` | W | `{ group, event_id }` atau `{ all: true }` | `{ requested: n }` (diproses ulang oleh service pemilik group) |
| `DELETE /v1/admin/platform/bus/dead-letters` | W | `{ group, event_id }` | `{ deleted: n }` |

```ts
PlatformOverview = {
  generated_at,
  services: { name, ok, latency_ms, uptime_s, memory_mb, settings_loaded_at, metrics: Record<string, number|string> }[],
  kpis: { users_total, users_7d, artists, orgs, tracks_live, releases_in_review, streams_today, streams_28d,
          bookings_active, bookings_settled, gmv_offair, escrow_held, tickets_sold, ticket_gmv, kyc_pending, disputes_open },
  bus: { events_total, max_lag, dead_letters },
  storage: { disk_used_pct, disk_free_bytes, db_bytes, uploads_bytes, backups_bytes, last_backup_at, warning: boolean },
  alerts: { level: "info"|"warning"|"critical", message, href }[],
  settings_version, maintenance: boolean }
StorageOverview = {
  disk: { path, total_bytes, used_bytes, free_bytes, used_pct, warn_pct },
  buckets: { name: "uploads"|"backups"|"branding", description, path, files, bytes, quota_bytes, used_pct, by_type: { type, files, bytes }[] }[],
  database: { total_bytes, schemas: { schema, service, bytes, tables, rows_est }[], largest_tables: { schema, table, bytes, rows_est }[] },
  bus: { events, bytes, oldest_at, prunable },
  retention: { bus_days, idempotency_days },
  trend: { at, disk_used_bytes, db_bytes, uploads_bytes, backups_bytes }[] }
StoredFile = { bucket, key, size, content_type, modified_at, url: string|null, referenced: boolean|null }
Backup = { id, filename, status: "RUNNING"|"COMPLETED"|"FAILED", size_bytes, sha256, trigger: "manual"|"schedule", note, error, started_at, finished_at, created_by }
DeadLetter = { group, event_id, topic, error, attempts, failed_at, retry_requested_at }
```

Internal: `GET /internal/settings` (platform, token service) → `{ version, values }`; `GET /internal/stats` (semua service, otomatis dari service-kit) → `{ service, uptime_s, memory_mb, settings_loaded_at, metrics }`; `GET /internal/media/references` (catalog) → `{ files: string[] }` nama file di bucket uploads yang masih dipakai.

IAM tambahan (Super Admin):

| Method & Path | Akses | Body | Respons |
|---|---|---|---|
| `GET /v1/admin/iam/admins` | R | | `{ data: (Me & { admin_role, suspended_at })[] }` |
| `PATCH /v1/admin/iam/users/:id` | W | `{ admin_role?: AdminRole\|null, suspended?: boolean, reason }` | `Me & { admin_role, suspended_at }` (tidak bisa mencabut SUPER_ADMIN terakhir / menangguhkan diri sendiri) |

Pengguna yang ditangguhkan: OTP & refresh ditolak `403`. `Me` kini memuat `admin_role`.

Branding & tema (grup `branding`, semua publik): `branding.logo_url` (logo latar terang), `branding.logo_dark_url` (latar gelap; kosong = logo terang), `branding.icon_url` (ikon + favicon, persegi), `appearance.dashboard_theme` ∈ `light|dark|system` (default dasbor B2B), `appearance.allow_user_theme` (pengguna boleh override; pilihan disimpan per perangkat). Nilai gambar hanya boleh path `/v1/platform/branding/<file>.svg|png` yang sudah diunggah; file yang sedang dipakai tidak bisa dihapus dari bucket (`409`).

Penegakan di gateway: `maintenance.enabled` → semua non-GET selain `/v1/auth`, `/v1/admin`, `/v1/platform`, `/v1/webhooks`, POST pemutaran (`/v1/playback/*`, `/v1/events/play`, `/v1/live/streams/:id/playback|heartbeat`) (dan token admin) dijawab `503 { type: "https://rave.id/problems/maintenance", detail: maintenance.message }`; `modules.booking=false` / `modules.ticketing=false` / `modules.waitlist=false` → non-GET ke prefix terkait `503 { type: ".../module-disabled" }`; rate limit membaca `security.rate_limit_*`.

### Ruang berita (/berita)

Artikel berita dikelola dari Back Office → Konten → **Ruang Berita** (`/admin/news`, izin `news.publish`) dan disajikan publik di `/berita`. Teks dwibahasa disimpan per bahasa (`content.id` wajib, `content.en` opsional — bidang Inggris kosong memakai teks Indonesia). Status tersimpan `draft | published | archived`; **terjadwal** = `published` dengan `published_at` di masa depan (publik memfilter `published_at ≤ now()`, jadi tayang tepat waktu tanpa job). Paling banyak satu `featured` (cerita utama; menyetel satu melepas yang lain). Waktu baca dihitung server (±200 kata/menit). Aturan bersama: `@rave/domain/news`. Semua perubahan tercatat di audit log (`news.create|update|publish|schedule|unpublish|archive|delete`).

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/platform/news` | publik | `category? (Rilis\|Scene\|Produk\|Event\|Wawancara), limit? (≤100, default 60), offset?`; bahasa dari `Accept-Language` | `{ data: NewsSummary[], total, categories: Record<category, n> }` (`cache-control: public, max-age=60`) |
| `GET /v1/platform/news/:slug` | publik | | `NewsSummary & { body: NewsBlock[], updated_at, related: NewsSummary[3] }` — `404` bila draf/terjadwal/arsip |
| `GET /v1/admin/platform/news` | `news.publish` | `status? (all\|draft\|scheduled\|published\|archived), q?, category?` | `{ data: NewsRow[], counts: { all, draft, scheduled, published, archived } }` |
| `POST /v1/admin/platform/news` | `news.publish` | `{ category, content: { id: { title, excerpt?, image_alt?, body? }, en? }, slug?, author? ("Tim RAVE"), image_url?, featured? }` | `201 NewsDetail` (draf; slug otomatis dari judul, `409` bila slug eksplisit dipakai) |
| `GET /v1/admin/platform/news/:id` | `news.publish` | | `NewsDetail` |
| `PATCH /v1/admin/platform/news/:id` | `news.publish` | bidang POST (parsial) | `NewsDetail`; `422` bila artikel tayang kehilangan bidang wajib |
| `POST /v1/admin/platform/news/:id/publish` | `news.publish` | `{ published_at?: ISO }` (kosong = sekarang; masa depan = jadwalkan; arsip memakai tanggal aslinya) | `NewsDetail`; `422` bila belum ada ringkasan, isi, foto utama, atau teks alternatif foto |
| `POST /v1/admin/platform/news/:id/unpublish` | `news.publish` | | `NewsDetail` (kembali draf, `featured` dilepas) |
| `POST /v1/admin/platform/news/:id/archive` | `news.publish` | | `NewsDetail` (hilang dari publik, `featured` dilepas) |
| `DELETE /v1/admin/platform/news/:id` | `news.publish` | | `204`; `409` bila tayang/terjadwal |

```ts
NewsBlock = { p: string } | { h: string } | { quote: string; by: string }
NewsSummary = { slug, category, title, excerpt, image, image_alt, author, date /* published_at */, read_min, featured }
NewsRow = { id, slug, category, status: "draft"|"scheduled"|"published"|"archived", title, excerpt, image_url, author, featured, read_min,
            has_en, published_at, created_at, updated_at, updated_by }
NewsDetail = NewsRow & { content: { id: { title, excerpt, image_alt, body: NewsBlock[] }, en: { … } | null } }
```

Foto utama diunggah lewat `POST /v1/studio/uploads` dengan `{ kind: "artwork", purpose: "news" }` (izin `news.publish`; JPEG/PNG ≤ 8 MB, sisi pendek ≥ 600 px; peringatan bila bukan 16:9 atau lebar < 1600 px). `image_url` menerima `/v1/catalog/media/…` atau URL `https://`.

#### Dasbor Super Admin — `/v1/admin/platform/insights/*` (#120)

Semua agregat (tanpa id/email/nama/telepon orang). Dilayani `platform` yang memanggil `GET /internal/insights/*` tiap service (hanya token service, `requireServiceOnly`) secara paralel; **timeout 3 dtk per service**, kueri domain `statement_timeout` 5 dtk (transaksi READ ONLY). Bagian yang gagal → `null` dan nama service masuk `partial: string[]` (HTTP tetap 200). Cache dalam proses **10 menit per (bagian, rentang)**; bagian yang gagal di-cache **negatif 20 dtk** (tidak dihantam ulang); respons ber-header `Cache-Control: no-store`; `generated_at` = waktu data tertua. Kontrak `/overview` tidak berubah. Tanpa ekspor.

**`summary?range=`** — `{ range, generated_at, partial, definitions, kpis, iam, playback, finance, ticketing, catalog, booking }`
- `kpis` (datar, `null` bila bagian sumbernya gagal): `users_total, users_new, dau, wau, mau, listeners_mau, streams, premium_active, pro_active, subscription_revenue_net, ticket_gmv_gross, tickets_sold, events_upcoming, releases_new, kyc_pending, releases_in_review, disputes_open`.
- **Definisi uang (rupiah utuh, ADR-0003)** — semuanya **basis kas pada saat dibayar/diselesaikan** (bukan MRR/pendapatan diakui), **jendela geser N hari** (bukan bulan kalender), tidak dikurangi biaya Midtrans/diskon; `definitions.kpis.<kpi>` memuat `{label: ACTUAL|ESTIMATED, formula, note}` per KPI:
  - `subscription_revenue_net` (ACTUAL) = Σ `premium_orders.dpp` + Σ (`pro_orders.total − ppn`) PAID, `paid_at` dalam rentang → neto PPN, sama dengan laporan Premium/Pro (order komplimen Pro total 0 = 0). `finance.subscription_billed_gross` = termasuk PPN.
  - `ticket_gmv_gross` (ACTUAL) = Σ `orders.total` berstatus **PAID atau REFUNDED**, `paid_at` dalam rentang (kotor sejati). `ticket_refunds` (ACTUAL) = Σ `finance.refunds.amount` TICKET_ORDER COMPLETED menurut `completed_at` dalam rentang (dipakai data finance, bukan perkiraan `orders.refund_amount`). **`ticket_gmv_net` = gross − refunds (angka utama)**; null bila ticketing/finance gagal. `ticket_service_fee` (ACTUAL) = Σ `invoices.fee_amount` TICKET_ORDER PAID − Σ `refunds.fee_amount` COMPLETED dalam rentang (rincian di `finance.ticket`). Jangan menjumlahkan `finance.invoices_paid.TICKET_ORDER` dengan GMV tiket (angka yang sama dari sisi invoice); `invoices_paid` mengecualikan SUBSCRIPTION.
  - `booking.booking_contracted_value_snapshot` (ESTIMATED) = Σ `agreed_fee` booking terkunci — snapshot saat ini, **bukan** per rentang dan **bukan** uang masuk (uang masuk booking = `invoices_paid.BOOKING_*`). (Dahulu bernama `contracted_value`; endpoint baru di rilis ini sehingga tidak ada klien lama.)
- Pengguna aktif: `dau/wau/mau` = pengguna unik dengan refresh token baru (login/rotasi) dalam 1/7/30 hari. `iam.active.series` = deret harian (hari WIB) dari rangkuman `iam.daily_active` (job `daily-active` tiap 30 mnt) — **dimulai dari hari pertama yang tercatat**, tanpa nol palsu; `series_days` = panjangnya (≤ rentang). `playback.listeners_mau` = pendengar unik 30 hari (stream tidak mencurigakan). `playback.streams` dari agregat harian `agg_artist_daily` (tertinggal ±5 dtk).
- `iam.users.by_role`: pengguna unik per jenis org (`artist|management|label|promotor|venue|creator`) + `admin` + `listener_only`; `premium.by_type` serupa. Nilai `0 < x < k` dikirim **`null`** ("< k"). Bila jumlah sel tersembunyi masih < k (mis. tepat satu sel null), sel terlihat terkecil ikut disembunyikan sampai jumlah tersembunyi ≥ k (`hideSmallRecord`); total tetap pasti. Berlaku juga untuk `org_types`. Alias kota: seluruh wilayah DKI ("DKI Jakarta", "Jakarta Raya", Jakarta Pusat/Utara/Barat/Selatan/Timur) → kota kanonik `jakarta` (satu titik heat).

**`demographics`** — `{ k, generated_at, partial, iam, ticketing }`; setiap akses dicatat ke audit log (`insights.demographics.view`, gagal mencatat → gagal tertutup 500).
- Ambang **k = 10** (`INSIGHTS_K_MIN` di `packages/domain/src/insights.ts`; terpisah dari `K_ANONYMITY_MIN=50` milik artis); hanya rincian satu dimensi (tanpa silang). **Suppresi komplementer** (`suppressGroup`): sel < k digabung; `other`, `unknown`, `provinces_other`, `cities_other` selalu `0` atau `≥ k` — bila residu `0 < x < k`, `unknown` dilebur ke `other` dan sel terlihat terkecil ikut dilebur sampai ≥ k; bila seluruh data < k, `other = null`. `unknown`/`*_other` dibulatkan ke kelipatan 5. `fill_rate` (2 desimal) = `null` bila jumlah terisi atau komplemennya `< k`.
- `iam`: `users_total`; `provinces: {code (BPS 2 digit), name, count}[]` + `provinces_other` + `unknown` (kota kosong/tak dikenali, mis. "Lainnya"); `cities: {key, label, count}[]` + `cities_other` — **`key` = nama kanonik kamus** (mis. "Kota Bandung", "bandung jawa barat" → `bandung`; "Jogja" → `yogyakarta`), teks bebas pengguna tidak pernah dikembalikan; kota yang hanya berupa nama provinsi/kota kecil tanpa koordinat hanya dihitung di provinsi; `age {fill_rate, cells[<18,18-24,25-34,35-44,45-54,55+], other}`; `gender`; `locale` (`id|en|unset`); `signup_method`; `org_types: {key, count|null, below_k?}[]` (count < k → `null`).
- Kota → provinsi lewat kamus statis `packages/domain/src/geo-id.ts` (`provinceCodeForCity`) — tanpa migrasi, tanpa data baru.
- **`iam.heat: {lat, lng, weight, label}[]`** untuk heatmap OpenStreetMap: titik = **pusat kota** dari kamus statis (`cityCoords`, 2 desimal), `weight` = jumlah pengguna di kota itu (varian penulisan se-koordinat digabung), **hanya titik ≥ k**; sisanya tidak dipetakan (tetap terhitung di `provinces_other`/`unknown`). Ini BUKAN geolokasi pengguna: tidak ada GPS/IP yang dikumpulkan atau disimpan dan tidak ada kolom lokasi baru.
- `ticketing`: `event_cities: {key, events, tickets}[]`, `heat_events: {lat, lng, weight (=tiket terjual non-refund), label}[]` (atribut acara publik → tanpa k).

**`analytics?range=`** — `{ range, generated_at, partial, content, checkout, ticketing }`
- `content` (playback + catalog; `null` + `partial` bila salah satu gagal): `top_tracks[{title, artist, genre, streams}]` (10), `top_artists[{name, streams}]`, `top_genres[{genre, streams}]` (dari 100 lagu teratas, `genre_basis`). **Entitas publik saja** (rilis LIVE) — lagu/artis non-publik dibuang.
- `checkout`: per tujuan invoice (`TICKET_ORDER|BOOKING_DP|BOOKING_SETTLEMENT|SUBSCRIPTION|TIP`) `{created, paid, rate (% | null)}` untuk invoice dibuat dalam rentang.
- `ticketing`: `orders {created, paid, rate}`, `tickets_by_city[{key, tickets|null, below_k?}]` (tickets < k → `null`).

Internal (tidak lewat gateway): `GET /internal/insights/{summary,demographics,analytics}` di iam/playback/finance/ticketing/catalog/booking (sesuai kontrak di `packages/domain/src/insights.ts`) dan `GET /internal/insights/entities?tracks=&artists=` (catalog; ≤100 uuid).

## 10. Live Streaming (konser & sesi live)

Service `live` (port **4010**, schema `live`). Gateway: `/v1/live` dan `/v1/admin/live` → live. Feature flag `modules.live` (non-GET ditolak `503 module-disabled`; UI menyembunyikan menu).
Pipa media: **ingest** RTMP (`rtmp://<host>:1935/live/<stream_key>` — OBS, Larix, ffmpeg) atau **browser** (kamera via MediaRecorder, potongan WebM lewat HTTP) → ffmpeg (supervisor, restart otomatis) → **HLS** (`storage/live/<id>/`) → pemutar hls.js (Safari: HLS native).
Status: `SCHEDULED → LIVE ⇄ INTERRUPTED → ENDED`. `INTERRUPTED` = publisher putus; bila tersambung lagi dalam `live.reconnect_grace_seconds` kembali `LIVE` (HLS menyisipkan discontinuity), bila tidak → `ENDED (reason: "signal_lost")`. Stream yang sudah `ENDED` tidak bisa disiarkan ulang (buat stream baru).
Akses tonton: `PUBLIC` (siapa saja; anonim boleh) atau `TICKET` (wajib tiket VALID/CHECKED_IN untuk `event_id` di ticketing; integrasi ke halaman event).
Event domain: `live.stream.started { streamId, orgId, artistId, title }` → notifikasi follower artis ("… sedang live"); `live.stream.ended { streamId, reason, durationS, peakViewers }`.

```ts
LiveStatus = "SCHEDULED" | "LIVE" | "INTERRUPTED" | "ENDED"
LiveStream = {
  id, title, description: string|null, status: LiveStatus, access: "PUBLIC"|"TICKET",
  event: { id, slug, title, city, starts_at } | null,          // terisi bila terkait event ticketing
  artist: { id, name, slug, image_url } | null,
  org: { id, name, type: "ARTIST"|"PROMOTOR"|"MANAGEMENT"|"LABEL" },
  cover_url: string|null, scheduled_at, started_at, ended_at, ended_reason: string|null,
  viewers: number,            // penonton aktif (heartbeat ≤ 30 dtk)
  peak_viewers, total_views,  // total = penonton unik
  ingest: "rtmp"|"browser"|"demo"|null,   // sumber yang sedang aktif
  chat_enabled: boolean, is_demo: boolean,
  // hanya untuk anggota org pemilik / admin:
  key_hint?: string            // 4 karakter terakhir stream key
}
ChatMessage = { id: number, user_id, display_name, body, created_at, mine: boolean }
StreamHealth = { status, ingest, uptime_s, bitrate_kbps: number|null, last_segment_at: string|null, segment_age_s: number|null,
                 transcoder: "idle"|"starting"|"running"|"restarting"|"failed", restarts: number,
                 audio: "copy"|"encode"|null,   // copy = audio AAC dari encoder disalin tanpa encode ulang
                 viewers, warnings: string[] }
```

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/live/streams` | publik | `status=live\|upcoming\|ended` (live = LIVE+INTERRUPTED), `artist_id?`, `event_id?`, `org_id?`, `limit?` | `{ data: LiveStream[] }` (live: urut viewers desc; upcoming: scheduled_at asc; ended: ended_at desc) |
| `GET /v1/live/streams/:id` | publik | | `LiveStream & { can_watch: boolean, access_reason: null\|"login_required"\|"ticket_required"\|"not_live" }` |
| `POST /v1/live/streams/:id/playback` | publik/login | | `{ hls_url, expires_at }` — `hls_url` sudah bertanda tangan (token di query). Siaran **PUBLIC**: token anonim 6 jam. Siaran **TICKET**: token terikat akun penonton dan berlaku 10 menit (klien memperbarui lewat `POST /playback` sebelum `expires_at`; tiket dicek ulang tiap pembaruan, jadi tiket yang di-refund berhenti bekerja ≤ 10 menit). `401` login dibutuhkan (TICKET), `403 { type: ".../ticket-required", event_id, event_slug }`, `409 { type: ".../not-live" }` |
| `GET /v1/live/hls/:id/index.m3u8?token=` | token (+ `Authorization: Bearer` untuk siaran TICKET) | | playlist HLS (URL segmen ditulis ulang membawa token); `404` bila belum ada segmen; `403` bila token tidak sah/kedaluwarsa, atau token siaran bertiket dipakai tanpa Bearer / oleh akun lain (#14). Pemutar non-web wajib mengirim Bearer pada setiap request HLS siaran bertiket |
| `GET /v1/live/hls/:id/:segment.ts?token=` | token | | segmen MPEG-TS |
| `POST /v1/live/streams/:id/heartbeat` | publik | `{ viewer_id: uuid }` (dibuat klien, disimpan di sessionStorage; user login dipakai sub-nya) | `{ viewers, status }` — kirim tiap 15 dtk selama memutar |
| `GET /v1/live/streams/:id/chat` | publik | `after?` (id terakhir), `limit?` (≤ 100) | `{ data: ChatMessage[] (urut naik), last_id, chat_enabled, slowmode_s }` — polling tiap 2 dtk |
| `POST /v1/live/streams/:id/chat` | login | `{ body: 1..300 }` | `ChatMessage` (201). `429` slowmode, `403` chat mati/stream selesai |
| `GET /v1/live/studio/streams` | anggota org | `org_id` | `{ data: LiveStream[] }` (semua status, termasuk key_hint) |
| `POST /v1/live/studio/streams` | OWNER/ADMIN/MEMBER org | `{ org_id, title (3..120), description?, scheduled_at?, access, event_id? (wajib bila TICKET), artist_id? (default: artis org ARTIST), cover_url? }` | `201 { stream: LiveStream, stream_key, rtmp_url, rtmp_server }` — **stream_key hanya ditampilkan sekali** |
| `PATCH /v1/live/studio/streams/:id` | idem | `{ title?, description?, scheduled_at?, access?, event_id?, cover_url? }` | `LiveStream` (`409` bila ENDED) |
| `POST /v1/live/studio/streams/:id/key` | idem | | `{ stream_key, rtmp_url, rtmp_server }` (rotasi; `409` saat LIVE) |
| `POST /v1/live/studio/streams/:id/ingest/start` | idem | `{ mime: string }` (mis. `video/webm;codecs=vp8,opus`) | `{ session_id, chunk_ms: 1000 }` — `409` bila sudah ada ingest aktif / ENDED; `429` bila `live.max_concurrent` tercapai |
| `PUT /v1/live/studio/streams/:id/ingest/:session/chunks/:seq` | idem | body biner (`video/webm`), seq mulai 0, kirim berurutan; ulang dengan seq sama aman (idempoten) | `{ received: seq, buffered: n }` |
| `POST /v1/live/studio/streams/:id/ingest/:session/stop` | idem | | `{ stopped: true }` (stream → INTERRUPTED, bukan ENDED; akhiri lewat `/end`) |
| `GET /v1/live/studio/streams/:id/health` | idem | | `StreamHealth` |
| `POST /v1/live/studio/streams/:id/end` | idem | | `LiveStream` (ENDED, reason `ended_by_host`) |
| `DELETE /v1/live/studio/streams/:id` | idem | | `{ deleted: true }` (hanya SCHEDULED/ENDED) |
| `GET /v1/admin/live/streams` | admin | `status?` | `{ data: (LiveStream & { health: StreamHealth })[] }` |
| `POST /v1/admin/live/streams/:id/stop` | admin | `{ reason (min 5) }` | `LiveStream` (ENDED, reason `moderation: …`) |
| `DELETE /v1/admin/live/chat/:messageId` | admin | | `{ deleted: true }` |

Pengaturan (grup `live`): `modules.live`, `live.max_concurrent` (stream LIVE bersamaan), `live.max_duration_hours` (dihentikan otomatis), `live.latency_mode` (`low` 1 dtk / `balanced` 2 dtk / `stable` 4 dtk per segmen), `live.reconnect_grace_seconds`, `live.chat_enabled`, `live.chat_slowmode_seconds`, `live.rtmp_enabled`, `live.browser_ingest_enabled`, `live.demo_channel` (dev: kanal demo yang selalu live), `live.watchdog_interval_seconds` (default 3, 1–30 dtk: pemeriksaan siaran & muat ulang stream key), `live.viewers_flush_seconds` (default 5, 2–60 dtk: hitung penonton). Kedua interval berlaku tanpa restart (dibaca ulang setiap putaran).

Transcoder HLS: video RTMP disalin (`-c:v copy`); audio RTMP **disalin** bila header audio FLV publisher = AAC (OBS/Larix/kanal demo), selain itu (Opus browser, MP3, tak diketahui ≤ 1,5 dtk setelah publish) di-encode ke AAC 128k. Salin yang gagal cepat (< 15 dtk) → restart berikutnya otomatis encode.
Seed: "Senja Kolektif — Live Session dari Studio" (PUBLIC, LIVE lewat kanal demo), "Pulang ke Utara Tour — Bandung (Live)" (TICKET, SCHEDULED, event ticketing #1), satu stream ENDED.

### Feed aktivitas (tab Feed aplikasi mobile; ADR-0008)

Agregator di service platform: aktivitas terbaru RAVE dalam satu daftar seragam, bisa difilter per kategori. **Publik** (tamu boleh; konten yang sudah publik saja), tanpa personalisasi.

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/feed` | publik | `category? (all\|playlists\|events\|live\|podcasts\|news, default all), limit? (1–50, default 20), cursor?` | `{ data: FeedItem[], next_cursor: string \| null, degraded?: kind[] }` — `400` bila parameter/kursor tidak valid. `cache-control: public, max-age=≤30`, `vary: accept-language` (judul/ringkasan berita mengikuti bahasa) |

```jsonc
FeedItem = {
  "id": "playlist:0193…",              // "<kind>:<id sumber>", stabil & unik
  "kind": "playlist|event|live|podcast|news",
  "occurred_at": "2026-12-21T04:05:06.123456Z",  // waktu aktivitas (µs); urutan menurun
  "title": "…", "subtitle": "…|null", "image_url": "…|null",
  "actor": { "id": "…", "name": "Raka", "avatar_url": "…|null" },   // hanya playlist & live (artis); tak ada email/username
  "target": { "type": "playlist|event|stream|episode|article", "id": "…", "slug": "…"? },
  "meta": { … },                       // per kind, lihat di bawah
  "pinned": true                       // hanya siaran yang sedang mengudara
}
```

| kind | occurred_at | subtitle | meta |
|---|---|---|---|
| `playlist` | playlist dibuat | deskripsi | `{ track_count, tags[] }` (playlist PUBLIC buatan pengguna, ≥ 1 lagu, pemilik aktif) |
| `event` | event diterbitkan | nama venue | `{ starts_at, ends_at, city, venue_name, min_price|null }` (PUBLISHED & belum berakhir; `target.slug`) |
| `live` | mulai (yang mengudara) / berakhir | artis atau org | `{ is_live, status, viewers, started_at, ended_at, event|null }` (hanya siaran publik, bukan demo) |
| `podcast` | episode tayang | judul acara | `{ show: { id, title, publisher, category }, episode: { id, season, number, duration_ms, is_premium } }` (bukan audio fiksi) |
| `news` | `published_at` | ringkasan | `{ category, author, read_min, featured }` (`target.slug`) |

- **Siaran sedang mengudara** (maks. 3, penonton terbanyak dulu) disematkan di atas **halaman pertama** kategori `all`/`live` (`pinned: true`), dihitung dalam `limit`, dan tidak muncul lagi di halaman berikutnya. Siaran yang sudah selesai tampil `feed.live_recent_days` hari (default 7).
- **Kategori `all` adil:** urut waktu menurun, tetapi satu jenis ≤ 40% halaman selama jenis lain masih punya item (dilonggarkan bila jenis lain habis). Jenis yang modulnya dimatikan Super Admin (`modules.ticketing|live|podcasts`) dilewati.
- **Kursor** `next_cursor` buram (keyset per jenis; kirim apa adanya; `null` = habis). Tidak ada duplikat/item hilang antarhalaman walau waktu kembar.
- **`degraded`** (hanya `all`): jenis yang sedang gagal dimuat; sisanya tetap tampil dan respons tidak di-cache. Kategori tunggal yang sumbernya gagal → `502/504`.
- Hasil di-cache server `feed.cache_seconds` (default 30; Pengaturan → Konten). Rate limit umum gateway berlaku.
- Internal (service token, tidak lewat gateway): `GET /internal/feed[?limit&before&before_id]` di library, ticketing, live, catalog; `GET /internal/feed/pinned` di live; `POST /internal/users/public-profiles` di iam (`{ids≤200}` → hanya `{id,name,avatar_url}` akun aktif).

### 10.x Saweran Saweria (#51)

Dana saweran mengalir **langsung di Saweria**; RAVE hanya menyimpan tautan + kunci verifikasi (terenkripsi AES-256-GCM) dan menampilkan notifikasi. Tidak menyentuh finance.

| Endpoint | Auth | Keterangan |
|---|---|---|
| `GET/PUT /v1/live/studio/saweria?org_id=` | OWNER/ADMIN/MEMBER org | Baca/simpan `donation_url` (wajib `https://saweria.co/…`), `stream_key` (opsional saat update; tersamar di respons), `is_enabled`, `min_amount_idr` (default 5000). Respons memuat `webhook_url` = `<PUBLIC_WEB_URL>/v1/webhooks/saweria/<token>` |
| `POST /v1/live/studio/saweria/test` | idem | Suntik saweran uji Rp25.000 ke siaran LIVE/INTERRUPTED org (409 bila tak ada) |
| `GET /v1/live/studio/streams/:id/tips` | anggota org | Ringkasan: `tips`, `donors`, `total_idr` (tanpa tes) + `overlay_url` |
| `POST /v1/webhooks/saweria/:token` | publik, header `Saweria-Callback-Signature` | 404 token tak dikenal · 401 tanda tangan salah/kunci kosong · 200 `{ignored: disabled\|below_min\|no_live}` · 200 `{ok, duplicate}`. Rate limit gateway 120/menit per token |
| `GET /v1/live/overlay/:id/alerts?token=&after=` | token HMAC per siaran | Untuk OBS Browser Source (`/live/overlay/:id?token=…[&tts=1]`); panggilan pertama hanya mengembalikan penanda |

- Alert disimpan di `chat_messages` (`message_type='TIP_ALERT'`, `meta` jsonb, `user_id` NULL); idempotensi lewat indeks unik parsial `(stream_id, meta->>'external_id')`. `GET …/chat` mengembalikan `type` + `tip` + `alert_seconds`; `GET /v1/live/streams/:id` memuat `tip: {donation_url, alert_seconds}` bila aktif.
- Nama & pesan donasi disensor (tautan selalu; kata judi/makian bila `live.saweria_profanity_mask`) → "[Pesan disensor moderator]". Moderator menghapus lewat `DELETE /v1/admin/live/chat/:id`.
- Pengaturan: `live.saweria_enabled`, `live.saweria_alert_duration_sec` (15; nominal ≥ Rp100.000 = 2×), `live.saweria_profanity_mask`.
- ⚠ Skema tanda tangan (HMAC-SHA256 hex atas `version+id+amount_raw+donator_name+donator_email`, kunci = Stream Key) bersumber implementasi pihak ketiga, **belum terverifikasi dokumentasi resmi Saweria** — uji dengan callback tes asli sebelum produksi; perubahan hanya di `packages/domain/src/saweria.ts`.

## 11. Iklan — kebijakan penayangan (tier Gratis)

Service `ads` (port **4011**, schema `ads`). Gateway: `/v1/ads` dan `/v1/admin/ads` → ads.
Domain: `packages/domain/src/ads.ts` — `AD_CATEGORIES` (tier `prohibited|restricted|general`), `AD_FIXED_RULES` (aturan yang tidak bisa diubah), `evaluateAdBreak(policy, state)` (keputusan jeda; murni), `categoryViolation()`, `AD_OUTCOME_LABEL`.
Pengaturan grup `ads` (registri settings): `ads.enabled`, `ads.break_interval_minutes`, `ads.min_streams_between_breaks`, `ads.max_ads_per_break`, `ads.max_ads_per_hour`, `ads.daily_grace_streams`, `ads.max_audio_seconds`, `ads.max_display_seconds`, `ads.skip_after_seconds`, `ads.audio_skippable`, `ads.frequency_cap_per_day`, `ads.blocked_categories`, `ads.podcast_preroll`, `ads.sensitive_adjacency`, `ads.house_ads_enabled`.
Hitungan "lagu" berasal dari event `playback.stream.qualified` (server), bukan laporan klien. Penargetan kota hanya bila consent `ads` (IAM `/v1/me/consents`) diberikan; kota pendengar hanya masuk agregat artis (analitik/EPK) bila consent `aggregate_sharing` diberikan — tanpa itu (atau IAM tak terjangkau) menjadi "Tidak diketahui"; tanpa consent hanya kontekstual (genre).

```ts
AdCreative = {
  impression_id, campaign_id, type: "audio"|"display", advertiser, title, body: string|null,
  image_url: string|null, audio_url: string|null, click_url: string|null, cta_label: string|null,
  theme_color: string|null,          // warna latar kartu display bila tanpa gambar
  duration_s, skippable_after_s: number|null,   // null = tidak bisa dilewati
  label: "Iklan" | "Dari RAVE", is_house: boolean
}
AdBreakResponse = { break_id: string|null, ads: AdCreative[], outcome: AdBreakOutcome, reason: string }
Campaign = {
  id, advertiser, name, category: AdCategory, license_ref: string|null, type: "audio"|"display",
  title, body, image_url, audio_url, click_url, cta_label, theme_color, duration_s,
  target_genres: string[], target_cities: string[], start_at, end_at: string|null,
  max_impressions: number|null, priority: 1..10, is_house: boolean,
  status: "DRAFT"|"PENDING_REVIEW"|"APPROVED"|"REJECTED"|"PAUSED"|"ENDED",
  review_note: string|null, reviewed_by_name: string|null, reviewed_at: string|null,
  created_by_name: string|null, created_at,
  stats: { impressions, completes, skips, clicks, ctr: number, completion_rate: number }
}
```

| Method & Path | Akses | Body / Query | Respons |
|---|---|---|---|
| `POST /v1/ads/break` | login (anonim → `outcome: anonymous`) | `{ placement: "between_tracks"\|"podcast_preroll", content?: { kind: "track"\|"episode", id, genres?: string[], content_warning?: boolean, premium?: boolean } }` — dipanggil pemutar saat lagu/episode selesai, **sebelum** item berikutnya mulai | `AdBreakResponse` (ads kosong bila tidak tayang) |
| `POST /v1/ads/impressions/:id/events` | login (pemilik impresi) | `{ event: "start"\|"complete"\|"skip"\|"click" }` | `{ ok: true }` — `409` bila skip sebelum `skippable_after_s` / iklan tidak bisa dilewati |
| `GET /v1/admin/ads/overview` | admin | `days=7` | `{ kpis: { impressions, completes, clicks, ctr, completion_rate, fill_rate, breaks, active_campaigns, pending_review }, by_day: { date, impressions, clicks, breaks }[], outcomes: { outcome, label, n }[], top_campaigns: Campaign[], policy: { fixed_rules: string[], categories: { key, label, tier, license, blocked: boolean }[], settings: Record<"ads.*", unknown> } }` — `policy.settings` = nilai pengaturan grup `ads` baca-saja untuk peninjau non-Super Admin |
| `GET /v1/admin/ads/campaigns` | admin | `status?` | `{ data: Campaign[] }` |
| `POST /v1/admin/ads/campaigns` | admin | field `Campaign` yang dapat ditulis (`advertiser, name, category, license_ref?, type, title, body?, image_url?, audio_url?, click_url?, cta_label?, theme_color?, duration_s, target_genres?, target_cities?, start_at?, end_at?, max_impressions?, priority?, is_house?`) + `submit?: boolean` | `201 Campaign` (DRAFT, atau PENDING_REVIEW bila `submit`). `422 { errors[{path,message}] }` bila melanggar kebijakan (kategori, durasi, URL non-https, audio tanpa `audio_url`) |
| `PATCH /v1/admin/ads/campaigns/:id` | admin | sebagian field di atas | `Campaign` — mengubah kampanye APPROVED mengembalikannya ke PENDING_REVIEW |
| `POST /v1/admin/ads/campaigns/:id/submit` | admin | | `Campaign` (PENDING_REVIEW) |
| `POST /v1/admin/ads/campaigns/:id/review` | Super Admin atau admin_role `OPS`/`CONTENT_QC` | `{ approve: boolean, note?: string }` (note wajib bila menolak) | `Campaign` (APPROVED/REJECTED). Kebijakan dicek ulang saat menyetujui. Pembuat kampanye tidak boleh meninjau kampanyenya sendiri (kecuali Super Admin) |
| `POST /v1/admin/ads/campaigns/:id/pause` / `/resume` | admin | | `Campaign` |
| `DELETE /v1/admin/ads/campaigns/:id` | admin | | `{ deleted: true }` (hanya DRAFT/REJECTED tanpa impresi) |
| `POST /v1/admin/ads/simulate` | admin | `{ premium, anonymous?, consent?, placement, premium_content?, content_warning?, streams_today, streams_since_break, minutes_since_break: number\|null, ads_last_hour, city?, genres? }` | `{ outcome, label, slots, trace: { rule, pass, detail }[], eligible_campaigns: { id, name, advertiser, is_house, reason: string\|null }[] }` — memakai pengaturan saat ini |

Seed: 3 promosi internal (Premium, event, live), 2 kampanye berbayar fiktif disetujui (kategori `food_beverage`, `telco`), 1 kampanye `finance` menunggu tinjauan.


## 12. Unduhan offline Premium (P-7, ADR-0004)

Desain, skema kripto & batas keamanan: **`docs/adr/0004-unduhan-offline.md`** (perlindungan lisensi, bukan DRM penuh).
Saklar & batas = pengaturan platform grup `download` (+ `subscription.download_devices`); `download.enabled` default **mati**.

Galat berupa Problem Details dengan `code` (klien memetakan aksi; `detail` ID/EN mengikuti `Accept-Language`):

| `code` | Status | Kapan |
|---|---|---|
| `offline_disabled` | 403 | `download.enabled` mati (daftar perangkat, terbit/daftar/recheck lisensi) |
| `rollout_not_included` | 403 | `download.allow_user_ids` tidak kosong & akun tidak terdaftar |
| `premium_required` | 403 | Gratis / Premium kedaluwarsa (+ `upgrade_url`) |
| `tier_not_allowed` | 403 | paket tidak ada di `download.tiers` |
| `account_suspended` | 403 | akun ditangguhkan/dihapus |
| `podcast_disabled` | 403 | episode saat `download.podcast_enabled` mati |
| `device_not_found` | 404 | perangkat tidak ada / milik akun lain |
| `device_revoked` | 403 | perangkat sudah dicabut · daftar ulang kunci yang baru dicabut (`retry_after_s`) |
| `device_rate_limited` | 429 | pendaftaran perangkat baru > `download.devices_per_day` / 24 jam (`retry_after_s`, header `Retry-After`) |
| `device_limit` | 409 | perangkat aktif = batas (`limit`, `devices[]`) |
| `device_full` | 409 | lisensi aktif perangkat = `download.max_tracks_per_device` (`limit`) |
| `rate_limited` | 429 | lisensi baru + permintaan menunggu (202) > `download.rate_per_user_hour` (`retry_after_s` 3600), konten menunggu > `download.pending_per_user` (`retry_after_s` 60), recheck > `download.recheck_per_minute`, atau laporan putar offline > `download.report_per_minute` / batch lain akun sedang diproses (§12.1) (header `Retry-After`) |
| `queue_full` | 503 | antrean global penyiapan berkas penuh (`download.queue_max`) — `retry_after_s` + header `Retry-After`; tidak menambah antrean |
| `upstream_error` | 502 | galat layanan internal (iam/catalog) tanpa padanan kode di atas; ulangi nanti |
| `content_not_found` | 404 | lagu/episode tidak ada atau tidak tayang (rilis bukan LIVE) |
| `content_not_allowed` | 403 | `offline_allowed = false` |
| `content_unavailable` | 409 | tidak ada rendisi AAC (URL eksternal/embed/transcoding gagal) |

| Method & Path | Auth | Body / Query | Respons |
|---|---|---|---|
| `GET /v1/offline/pubkey` | – | | `{ alg: "Ed25519", kid, public_key (base64url 32 byte), spki_pem }` (cache 1 jam) |
| `POST /v1/offline/licenses` | ✓ | `{ device_id, track_id }` atau `{ device_id, episode_id }` | `201 OfflineLicense & { download }` baru · `200` lisensi aktif yang sama diperpanjang (idempoten, tidak dihitung rate) · `202 { status: "preparing", retry_after_s }` + header `Retry-After` (berkas terenkripsi sedang dibuat — ulangi) |
| `GET /v1/offline/licenses` | ✓ | `?device_id=&status=ACTIVE\|REVOKED\|EXPIRED\|all (default ACTIVE)&cursor=&limit=` | `{ data: OfflineLicense[], next_cursor }` (hanya milik sendiri) |
| `DELETE /v1/offline/licenses/:id` | ✓ pemilik | | `OfflineLicense` (`REVOKED`, `revoke_reason: "USER_REMOVED"`; idempoten; milik orang lain `404`; tetap dilayani saat fitur mati) |
| `POST /v1/offline/recheck` | ✓ | `{ device_id, license_ids: uuid[] (≤ 2000) }` | `{ checked_at, next_recheck_at, renewed: { license_id, expires_at, recheck_at, license: SignedLicense }[], revoked: { license_id, reason }[], expired: uuid[], unknown: uuid[], unchanged: uuid[] }` — `unchanged` (aditif): masih ACTIVE tetapi belum melewati separuh interval cek ulang, tidak diperpanjang (simpan lisensi lama). `429` > `download.recheck_per_minute` |

```ts
Device = { id, platform, name, app_version: string|null, key_fingerprint /* sha256 hex titik publik */, created_at, last_seen_at, revoked_at: string|null }
OfflineLicense = { id, status: "ACTIVE"|"REVOKED"|"EXPIRED", device_id, track_id: string|null, episode_id: string|null,
  issued_at, expires_at, recheck_at, revoked_at: string|null,
  revoke_reason: null|"MEMBERSHIP"|"DEVICE_REVOKED"|"CONTENT_WITHDRAWN"|"ACCOUNT_SUSPENDED"|"USER_REMOVED",
  artifact: { id, version, size, sha256, codec_label },
  license: SignedLicense | null /* hanya ACTIVE & belum kedaluwarsa */ }
download = { url /* /v1/catalog/media/ofl-….rofl?exp&sig — Range didukung, berlaku 6 jam */, expires_at, size, sha256 }
SignedLicense = { alg: "Ed25519", kid, payload /* base64url byte JSON */, sig /* base64url Ed25519(payload bytes) */ }
LicensePayload = { v: 1, typ: "rave.offline.license", license_id, user_id, device_id, track_id|null, episode_id|null,
  artifact: { id, version, format: "RAVEOFL1", rendition: "normal"|"low", codec_label, mime: "audio/mp4", size, plain_size, sha256 },
  key: { alg: "ECDH-ES+HKDF-SHA256+A256GCM", epk, iv, ct }, issued_at, expires_at, recheck_at }
```

### 12.1 Laporan putar offline — `POST /v1/events/offline-plays` (T6)

Perangkat mengirim putar dari unduhan saat online lagi (boleh berkali-kali; kirim ulang aman). **Tidak** di-gate
`download.enabled`: putar dari lisensi yang sah tetap dibayar ke artis walau fitur dimatikan. Tetap dilayani saat mode
pemeliharaan. Putar yang lolos menjadi qualified stream lewat logika yang SAMA dengan `POST /v1/events/play`
(ambang `royalty.qualified_stream_seconds`, fraudCheck `RATE_LIMIT`/`LOOP_31S`, agregat, pendengar harian), dengan sumber
`offline` dan dihitung sebagai stream Premium (tanpa iklan).

```ts
// Request (≤ 200 putar per batch; satu dari track_id / episode_id)
{ device_id: uuid,
  plays: { seq: int ≥ 0 /* penghitung monoton per perangkat — kunci idempotensi (device_id, seq) */,
           license_id: uuid, track_id?: uuid, episode_id?: uuid,
           started_at: ISO-8601 dengan offset /* jam perangkat saat mulai putar */,
           played_ms: int 0..86 400 000 }[] }
// 200
{ device_id, received_at, accepted: n, duplicate: n, rejected: n, qualified: n,
  results: ( { seq, status: "accepted", qualified: boolean, played_ms /* setelah dipangkas */ }
           | { seq, status: "duplicate", original: "accepted"|"rejected", reason: string|null }
           | { seq, status: "rejected", reason: OfflinePlayReject } )[] /* urutan = urutan request */ }
```

| `reason` | Kapan | Disimpan* |
|---|---|---|
| `license_not_found` | lisensi tidak ada / milik akun atau perangkat lain | tidak |
| `license_mismatch` | lisensi untuk konten lain | ya |
| `content_not_found` | konten sudah dihapus dari katalog | ya |
| `before_license` | `started_at` < lisensi pertama kali terbit (`created_at`; perpanjangan tidak menggeser batas) | ya |
| `after_license` | `started_at` ≥ `min(expires_at, revoked_at)` lisensi | ya |
| `after_device_revoked` | `started_at` ≥ waktu perangkat dicabut | ya |
| `after_membership` | Premium tidak aktif lagi dan `started_at` ≥ `member_until` (masa langganan berakhir) | ya |
| `in_future` | `started_at` atau `started_at + played_ms` > sekarang + 5 menit | ya |
| `too_old` | `started_at` < sekarang − `download.report_max_age_days` (default 35) | ya |
| `overlap` | beririsan > 1 dtk dengan putar lain yang diterima di **akun yang sama, perangkat mana pun** (atau mulai di ms yang sama) | ya |
| `daily_limit` | total putar **akun** (semua perangkat) di hari kalender WIB `started_at` > 24 jam | ya |

\* Disimpan = seq terpakai; kirim ulang seq itu → `duplicate` dengan `original: "rejected"` dan alasan yang sama.
Paling banyak 1000 penolakan disimpan per perangkat per hari WIB; lewat itu putar tetap dijawab `rejected` (final bagi
klien) tetapi seq tidak terpakai. Penolakan yang diterima > `download.report_max_age_days` + 1 hari lalu dihapus berkala.
`played_ms` dipangkas ke durasi konten + 5 dtk (durasi tidak diketahui → apa adanya; nilai asli disimpan untuk audit).
Putar < ambang qualified atau episode = `accepted` dengan `qualified: false` (tercatat, bukan stream royalti lagu).
Stream yang ditandai fraud = `accepted` dengan `qualified: false` (dikecualikan dari royalti, seperti jalur online).
`RATE_LIMIT` putar offline dihitung dua arah: tidak ada jendela 1 jam (menurut waktu dengar) yang berisi lebih dari
`streaming.fraud_max_streams_per_hour` stream non-fraud, apa pun urutan pengiriman.
Galat level batch (tidak ada yang disimpan; **bukan final** — simpan log & kirim ulang):

| Status | `code` | Kapan |
|---|---|---|
| `400` | — | body tidak valid / > 200 putar |
| `401` | — | tanpa token |
| `403` | `account_suspended` | akun ditangguhkan/dihapus (kirim ulang setelah akun dipulihkan) |
| `404` | `device_not_found` | perangkat tidak ada / milik akun lain (perangkat yang sudah dicabut tetap boleh melapor) |
| `429` | `rate_limited` | ember `download.report_per_minute` per akun (`retry_after_s: 60`), atau batch lain akun yang sama sedang diproses (`retry_after_s: 5`); header `Retry-After` |
| `502` | `upstream_error` | iam/catalog mengembalikan galat tanpa padanan (detail internal tidak diteruskan); `503/504` timeout hulu |

**Periode royalti** (ADR-0004 §Putar offline & royalti): stream offline masuk periode saat laporan **diterima**
(`qualified_streams.at = received_at`), bukan saat didengar; periode yang sudah ditutup/dihitung tidak pernah dibuka ulang.
Agregat analitik & pendengar harian memakai tanggal WIB saat didengar (`played_at`). Event `playback.stream.qualified`
untuk putar offline membawa `at` = waktu dengar, `source: "offline"`, `receivedAt` (aditif).
Internal `GET /internal/royalty/streams` juga mengembalikan `excluded.by_reason[]` (`reason, streams, listeners`; termasuk `TRACK_REPEAT` — stream ke-(`streaming.fraud_max_same_track_per_day`+1) dst. per pendengar × lagu × hari WIB tidak dibayar) dan `excluded.top[]` (akun dengan stream dikecualikan terbanyak) — dasar anomali `FRAUD_EXCLUDED`/`FRAUD_TOP_USER`. Aksi royalti (`compute`, `approve`, `reopen`, `publish`, pelepasan cadangan) dicatat di `audit_logs` finance (`royalty.*`, entity `royalty_period`).

Internal `GET /internal/royalty/streams` kini juga mengembalikan `offline: { streams, listeners, played_before_period }`
(sudah termasuk di `rows`); finance menampilkannya sebagai anomali info `OFFLINE_STREAMS` di draf periode.

Internal (antar-service, tidak lewat gateway): `GET /internal/offline/entitlement` (iam) dan `POST /internal/offline/key` (catalog)
hanya menerima token service + `x-internal-secret` — Super Admin ditolak `403` dan dicatat di audit (`internal.denied`).
Kewajiban validasi klien (header `RAVEOFL1`, `kid`, `user_id` = pengguna sesi, dsb.): ADR-0004 §Kewajiban klien.

Alur klien: buat pasangan ECDH P-256 sekali per instalasi → `POST /v1/me/devices` → `POST /v1/offline/licenses` (ulangi
selama 202) → unduh `download.url` (boleh `Range`/lanjut) → cek `sha256` → verifikasi lisensi dengan `GET /v1/offline/pubkey`
→ buka `key` dengan kunci privat perangkat (AAD `rave-ofl1:<track|episode>:<id>`) → dekripsi potongan `RAVEOFL1` saat
memutar. Setelah `recheck_at` dan online: `POST /v1/offline/recheck` dengan semua `license_id` perangkat; hapus berkas
untuk `revoked`/`expired`/`unknown`. Simpan log putar lokal dengan `seq` naik per perangkat; saat online kirim
`POST /v1/events/offline-plays` (≤ 200 per batch) dan hapus entri yang dijawab `accepted`/`duplicate`/`rejected` (semua final). Jangan memutar setelah `expires_at`. Recheck tetap dilayani saat mode pemeliharaan.

Studio: `offline_allowed` (bool) di Track (`PATCH /v1/studio/tracks/:id` — boleh pada rilis yang sudah tayang bila
body hanya `{ offline_allowed }`; body yang memuat `offline_allowed` wajib peran **OWNER/ADMIN** org artis, termasuk
anggota manajemen yang diberi akses artis — VIEWER/FINANCE/MEMBER `403`; body campuran pada rilis draf/ditolak, mis.
`{ title, offline_allowed }`, menyimpan keduanya dalam satu transaksi dan perubahan `offline_allowed` tetap diaudit &
memicu pencabutan — sama dengan body murni) dan Episode (`PATCH /v1/studio/podcasts/:id/episodes/:episodeId`, tidak memicu tinjauan
ulang). Mematikan → event `catalog.offline.revoked` → lisensi dicabut. Track publik kini memuat `offline_allowed` (aditif).

### 12.2 Laporan layanan — `GET /v1/admin/reports/downloads` (Super Admin)

| Method & Path | Auth | Respons |
|---|---|---|
| `GET /v1/admin/reports/downloads` | **Super Admin** (sama dengan laporan layanan lain; admin biasa `403`, tanpa token `401`) | `ServiceReport` (`packages/domain/src/reports.ts`) |

Dilayani **playback** (gateway → playback), yang mengagregasi data lokal + `GET /internal/reports/downloads` (iam,
hitungan perangkat) + `POST /internal/reports/downloads` `{ tracks ≤ 50, episodes ≤ 50 }` (catalog, artefak + judul
konten teratas). Kedua endpoint internal hanya token service (Super Admin `403` + audit `internal.denied`). Tidak
di-gate `download.enabled`: flag mati / data kosong → laporan valid berangka 0. iam/catalog tak terjangkau → KPI terkait
`value: null` + `hint` "Data … tidak tersedia" (bukan 5xx).

- **KPI**: perangkat aktif, perangkat dicabut (30 hari); lisensi aktif (belum lewat `expires_at`), lisensi baru (30 hari),
  dicabut (30 hari, total + satu KPI per `revoke_reason`: `MEMBERSHIP`, `DEVICE_REVOKED`, `CONTENT_WITHDRAWN`,
  `ACCOUNT_SUSPENDED`, `USER_REMOVED`), kedaluwarsa (30 hari); artefak siap / diproses (pending+processing) / gagal
  (`hint` = galat terakhir) + ukuran artefak siap (`bytes`); putar offline diterima / ditolak (`hint` = 3 alasan
  terbanyak) / qualified (30 hari, menurut waktu diterima); permintaan menunggu artefak (`offline_requests`, 1 jam).
- **`series`**: lisensi baru per hari (14 hari, WIB). **`extra_series[0]`** (aditif): putar offline diterima per hari.
- **`table`**: 10 konten paling banyak diunduh 30 hari (lisensi baru, pengguna unik, masih aktif, status artefak).
  **`extra_tables[0]`** (aditif): 10 artefak gagal terbaru (rendisi, percobaan, galat ringkas ≤ 160 karakter, waktu).

`extra_series` / `extra_tables` adalah field opsional baru di kontrak `ServiceReport` (aditif; klien lama mengabaikannya —
komponen web saat ini merender `series`/`table` utama dan galat artefak terakhir lewat `hint` KPI).
Indeks: playback `008_offline_report` (BRIN `created_at`/`received_at`, parsial REVOKED/EXPIRED), catalog
`022_offline_report` (parsial `failed`), iam `017_device_report` (parsial `revoked_at`).

## Audio master & rendisi streaming (catalog + playback)

- **Format master** Artist Studio: WAV, FLAC, AIFF, ALAC/AAC (M4A), MP3, OGG, Opus — divalidasi dengan ffmpeg (`transcoding.min_sample_rate_hz`, `transcoding.min_bit_depth` untuk master lossless). Master lossy diterima dengan peringatan (tanpa Lossless; AAC 320 hanya bila ≥ 256 kbps).
- **Rendisi** (`transcoding.renditions`, worker `audio-transcode` di catalog, antrean `uploads.transcode_status` dengan `FOR UPDATE SKIP LOCKED`, 3× percobaan): `low` AAC 64, `normal` AAC 160, `high` AAC 320, `lossless` FLAC (≤ 24-bit/96 kHz, hanya dari master lossless). Berkas: `/v1/catalog/media/<id>.<quality>.m4a|flac`.
- **Hak kualitas** (`packages/domain/src/audio.ts → resolvePlayback`): `high` & `lossless` khusus Premium; `streaming.lossless_enabled` mematikan Lossless (Premium turun ke AAC 320).
- **Perlindungan**: berkas `*.high.m4a` & `*.lossless.flac` hanya dengan URL bertanda tangan dari playback (`?exp&sig`, HMAC `MEDIA_SIGNING_SECRET`, kedaluwarsa bersama sesi) — tanpa tanda tangan 403. Rendisi gratis (`*.low.m4a`, `*.normal.m4a`) mengikuti `streaming.free_rendition_access`: `public` (bawaan, tanpa tanda tangan), `sign` (sesi menerbitkan URL bertanda tangan, tautan lama masih diterima), `enforce` (tanpa tanda tangan 403); `exp` dibulatkan ke `streaming.free_url_window_seconds` (ADR-0009). Klien wajib memakai `stream_url` dan membuat sesi baru bila media menjawab 403. `GET /v1/catalog/media/:file` mendukung `Range` (206) untuk seek.
- **Track** (publik) menyertakan `audio: { lossless, hires, sample_rate, bit_depth, codec, transcode_status } | null` — tanpa URL master.
- **File yatim** (panel Storage): referensi digabung dari catalog (artwork, master, rendisi) dan library (sampul playlist); salah satu tak terjangkau → pemindaian dibatalkan.


### Moderasi podcast (catatan perubahan)
- `POST /v1/admin/podcasts/episodes/:id/decision` menerima `expected_updated_at` (ISO; dari `updated_at` episode yang ditinjau) → 409 bila episode berubah. `approve` memvalidasi ulang berkas/embed/acara & menolak konten milik moderator sendiri (403).
- `POST /v1/admin/podcasts/shows/:id/changes` `{ action: approve|reject, reason?, expected_pending_at? }` — terapkan/tolak `shows.pending_changes`. `GET /v1/admin/podcasts/shows?pending=1` menyaring acara dengan perubahan tertunda; `GET .../episodes` kini memuat `pending_shows` dan metadata acara lengkap.
- Studio `PATCH /v1/studio/podcasts/:id` pada acara tayang + `podcast.require_review` → respons memuat `pending_changes` (versi publik tidak berubah). Respons acara menambah `pending_changes`, `pending_at`, `pending_note`.
- `cover_url` acara/episode hanya menerima `/v1/catalog/media/<unggahan artwork milik sendiri>` (atau nilai yang tidak berubah) → 422 selain itu.


### Audio: QC master & loudness (catatan perubahan)
- `uploads.audio_meta` (dan `GET /v1/studio/uploads/:id`) kini dapat memuat (aditif): `loudness { integrated_lufs, lra, true_peak_dbtp }`, `qc { version, flags[], bandwidth_hz, slope_db, analyzed_s, effective_sample_rate?, effective_bit_depth? }`, serta `effective_sample_rate` / `effective_bit_depth` di tingkat atas. `flags`: `upsampled_rate`, `padded_bit_depth`, `lossy_origin_suspect`, `true_peak_over`, `too_quiet`, `analysis_partial`. Hanya informasi — master tidak ditolak.
- `GET /internal/tracks/:id/media` → `loudness_gain_db` dihitung dari `loudness` + `transcoding.loudness_target_lufs` / `transcoding.true_peak_dbtp` bila ada pengukuran (selain itu nilai kolom `tracks.loudness_gain_db`).
- `uploads.renditions.<kualitas>.true_peak_dbtp` (internal, aditif): puncak berkas rendisi; tidak ada = belum diukur, `null` = tidak bisa diukur. `GET /internal/tracks/:id/media` menambah `rendition_gains_db { <kualitas>: dB }`; `loudness_gain_db` di `POST /v1/playback/sessions` memakai gain rendisi yang diputar.
- `streaming.lossless_max_resolution` default `16_44`. Rendisi FLAC dibuat pada min(plafon, resolusi efektif hasil QC).
- `GET /v1/admin/reports/streaming` menambah KPI egress (`bytes`) dan `extra_tables[0]` "Estimasi egress per kualitas".


## 13. Lampiran — endpoint tambahan (#41)

Daftar lengkap rute yang sebelumnya belum tercatat di bagian di atas, dihasilkan dari kode. Skema body/respons: lihat zod schema di handler terkait (`services/<svc>/src/routes.ts`). Kolom Akses: izin = permission RBAC; "login / publik (lihat kode)" = tidak ada guard izin khusus terdeteksi (guard bisa berupa kepemilikan/token di dalam handler).

### 13.ads

| Endpoint | Akses | Catatan |
|---|---|---|
| `POST /v1/admin/ads/campaigns/:id/{pause\|resume}` | admin | Jeda (APPROVED→PAUSED) / lanjutkan (PAUSED→APPROVED); 409 bila status tidak sesuai. |

### 13.booking

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/reports/booking` | Super Admin | — |
| `GET /v1/admin/reports/contract` | Super Admin | — |
| `GET /v1/booking/contracts/:id/preview-url` | login | Pratinjau: signed URL berbatas waktu (PDF disimpan privat) Default: PDF FINAL bila sudah dirender (kontrak ACTIVE), selain itu draf. `?kind=DRAFT` = draf yang ditandatang |
| `POST /v1/booking/contracts/:id/sign/request-otp` | login | Tanda tangan e-sign (native OTP): urutan Promotor → Manajemen → (Artis) ditegakkan di backend |
| `POST /v1/booking/contracts/:id/sign/verify-otp` | login | — |
| `GET /v1/booking/contracts/:id/audit-log` | login | Jejak audit (append-only): pihak dalam kontrak & admin |
| `GET /v1/booking/contracts/:id/versions` | login | Riwayat versi + diff variabel antar versi (versi lama read-only) |
| `GET /v1/booking/contract-files/*` | login / publik (lihat kode) | Unduh via signed URL: token = otorisasi (tanpa header Authorization agar bisa dimuat di <iframe>) Wildcard: token (~150 karakter) melebihi maxParamLength default Fastify  |
| `GET /v1/booking/verify/:contractId` | login / publik (lihat kode) | Verifikasi publik (hasil scan QR): status & hash, tanpa data sensitif |
| `GET /v1/booking/pro/insights.csv` | login / publik (lihat kode) | Ekspor CSV (paket Pro & Label) — satu baris per booking dalam rentang. |

### 13.catalog

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/artwork` | login / publik (lihat kode) | Kurasi artwork (izin catalog.curate): galeri semua sampul + ganti / minta ganti |
| `POST /v1/admin/artwork/:id/replace` | login / publik (lihat kode) | — |
| `POST /v1/admin/artwork/:id/request-change` | login / publik (lihat kode) | — |
| `GET /v1/admin/catalog/categories` | login / publik (lihat kode) | — |
| `POST /v1/admin/catalog/categories` | login / publik (lihat kode) | — |
| `PATCH /v1/admin/catalog/categories/:id` | login / publik (lihat kode) | — |
| `DELETE /v1/admin/catalog/categories/:id` | login / publik (lihat kode) | — |
| `PUT /v1/admin/catalog/categories/order` | login / publik (lihat kode) | — |
| `GET /v1/admin/qc/covers` | login / publik (lihat kode) | Pengajuan ganti sampul rilis yang sudah tayang |
| `POST /v1/admin/qc/covers/:id/decision` | login / publik (lihat kode) | — |
| `GET /v1/admin/qc/changes` | login / publik (lihat kode) | Pengajuan perubahan metadata rilis yang sudah lolos QC (Artist Studio) |
| `POST /v1/admin/qc/changes/:id/decision` | login / publik (lihat kode) | — |
| `GET /v1/admin/qc/artist-names` | admin `qc.review` | Pengajuan nama artis terverifikasi: `{ data: [{ artist_id, slug, image_url, current_name, pending_name, submitted_at }] }` |
| `POST /v1/admin/qc/artist-names/:artistId/decision` | admin `qc.review` | `{ approve, reason? }` (tolak: alasan ≥ 5 karakter) → `{ artist_id, approved, name }`; 409 bila tidak ada pengajuan |
| `GET /v1/admin/reports/transcoding` | Super Admin | — |
| `GET /v1/catalog/releases` | login / publik (lihat kode) | — |
| `GET /v1/catalog/demo-art/:file` | login / publik (lihat kode) | Karya demo lokal untuk data seed (pengganti host gambar eksternal) |
| `GET /v1/catalog/tracks/:id/share` | login / publik (lihat kode) | — |
| `POST /v1/catalog/tracks/:id/share` | login / publik (lihat kode) | — |
| `GET /v1/catalog/share/t/:id` | login / publik (lihat kode) | — |
| `GET /v1/catalog/share/t/:id/og.jpg` | login / publik (lihat kode) | — |
| `GET /v1/admin/reports/share` | Super Admin | — |
| `GET /v1/catalog/tracks/:id/spectrum` | login / publik (lihat kode) | — |
| `POST /v1/admin/catalog/spectrum/backfill` | Super Admin | Backfill (Super Admin): antrekan lagu LIVE yang belum punya amplop (atau versi lama; `retry_failed` = ulang yang gagal). |
| `GET /v1/admin/catalog/spectrum/status` | Super Admin | — |
| `PUT /v1/studio/releases/:id/cover` | login / publik (lihat kode) | — |
| `DELETE /v1/studio/releases/:id/cover/pending` | login / publik (lihat kode) | — |
| `POST /v1/studio/releases/:id/withdraw` | login / publik (lihat kode) | — |
| `PUT /v1/studio/releases/:id/changes` | login / publik (lihat kode) | — |
| `DELETE /v1/studio/releases/:id/changes` | login / publik (lihat kode) | — |
| `GET /v1/studio/tracks/:id/lyrics` | login / publik (lihat kode) | Lirik (teks biasa / LRC tersinkron) — dikelola artis langsung, semua status kecuali diturunkan |
| `PUT /v1/studio/tracks/:id/lyrics` | login / publik (lihat kode) | — |
| `DELETE /v1/studio/tracks/:id/lyrics` | login / publik (lihat kode) | — |
| `GET /v1/studio/tracks/:id/preview` | login / publik (lihat kode) | Pratinjau audio lagu (termasuk rilis yang belum tayang) untuk artis pengelola atau reviewer QC (qc.review). Master tidak publik → URL bertanda tangan berumur pendek; tida |

### 13.finance

| Endpoint | Akses | Catatan |
|---|---|---|
| `POST /v1/pro/orgs/:orgId/resume` | login / publik (lihat kode) | — |
| `DELETE /v1/pro/orgs/:orgId/scheduled-change` | login / publik (lihat kode) | Batalkan perubahan paket terjadwal. |
| `POST /v1/admin/pro/orgs/:orgId/revoke` | izin `billing.manage` | — |
| `GET /v1/admin/reports/payout` | Super Admin | — |
| `POST /v1/webhooks/pg/midtrans` | login / publik (lihat kode) | Notifikasi HTTP Midtrans (Payment Notification URL di dasbor Midtrans = <PUBLIC_WEB_URL>/v1/webhooks/pg/midtrans). Diverifikasi signature_key SHA-512 dengan server key; s |
| `GET /v1/admin/finance/payouts` | login / publik (lihat kode) | — |
| `POST /v1/admin/finance/payouts/:id/approve` | izin `finance.payout` | — |
| `POST /v1/admin/finance/payouts/:id/reveal` | izin `finance.payout` | — |
| `POST /v1/admin/finance/payouts/:id/complete` | izin `finance.payout` | — |
| `POST /v1/admin/finance/payouts/:id/reject` | izin `finance.payout` | — |
| `GET /v1/royalty/statements/:period/export.csv` | login / publik (lihat kode) | — |
| `GET /v1/admin/royalty/periods/:period` | login / publik (lihat kode) | — |
| `POST /v1/admin/royalty/periods/:period/approve` | login / publik (lihat kode) | — |
| `POST /v1/admin/royalty/periods/:period/reopen` | login / publik (lihat kode) | — |
| `POST /v1/admin/royalty/periods/:period/publish` | login / publik (lihat kode) | — |
| `GET /v1/admin/royalty/periods/:period/lines.csv` | login / publik (lihat kode) | Ekspor: rincian per pihak × lagu, dan laporan penggunaan untuk LMK/penerbit (REQ-ROY-04). |
| `GET /v1/admin/royalty/periods/:period/lmkn.xlsx` | login / publik (lihat kode) | Laporan penggunaan LMKN (REQ-ROY-04): template resmi terisi (.xlsx) + tabel log untuk unggah massal SILM (.csv). |
| `GET /v1/admin/royalty/periods/:period/usage.csv` | login / publik (lihat kode) | — |

### 13.gateway

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/version` | login / publik (lihat kode) | Versi build yang sedang berjalan (publik, tanpa rahasia) — dipakai web, smoke test pasca-deploy, dan status page. |

### 13.iam

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/iam/orgs` | login / publik (lihat kode) | Cari organisasi (Back Office: pengguna & organisasi, langganan RAVE Pro). |
| `POST /v1/auth/oauth/google/native` | login / publik (lihat kode) | Body `{ id_token, client?, accept_terms_version? }`. Akun baru + S&K aktif + versi tidak cocok → `400 { code:"TERMS_REQUIRED", terms_version }`, akun tidak dibuat |
| `GET /v1/auth/oauth/dev/authorize` | login / publik (lihat kode) | Halaman "provider" simulasi (dev saja): pilih email & nama → kembali ke callback seperti provider sungguhan. |
| `GET /v1/auth/oauth/:provider/callback` | login / publik (lihat kode) | — |
| `POST /v1/auth/oauth/:provider/callback` | login / publik (lihat kode) | — |
| `GET /v1/admin/reports/subscription` | Super Admin | — |
| `GET /v1/me/totp` | login / publik (lihat kode) | Verifikasi 2 langkah (2FA, aplikasi authenticator) |
| `POST /v1/me/totp/setup` | login / publik (lihat kode) | Langkah 1: buat secret baru (disimpan sebagai "pending" sampai dikonfirmasi dengan kode dari aplikasi). |
| `POST /v1/me/totp/enable` | login / publik (lihat kode) | Langkah 2: konfirmasi dengan kode dari aplikasi → aktif + kode pemulihan (ditampilkan sekali). Semua sesi lain dicabut (mis. sesi penyusup); perangkat ini menerima sesi b |
| `POST /v1/me/totp/recovery-codes` | login / publik (lihat kode) | Buat ulang kode pemulihan (yang lama tidak berlaku lagi). |
| `POST /v1/me/totp/disable` | login / publik (lihat kode) | Nonaktifkan: wajib kode authenticator / kode pemulihan (sesi yang dicuri saja tidak cukup). |
| `GET /v1/admin/iam/verifications` | izin `users.verify` | — |
| `POST /v1/admin/iam/verifications/:id/decision` | izin `users.verify` | — |
| `POST /v1/admin/iam/users/:id/verification/revoke` | izin `users.verify` | — |

### 13.live

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/reports/live` | Super Admin | — |
| `GET /v1/live/hls/:id/:file` | login / publik (lihat kode) | HLS: playlist ditulis ulang agar setiap URL segmen membawa token yang sama. |

### 13.notification

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/webhooks/whatsapp` | publik (verify token) | Handshake webhook Meta — §8.1 |
| `POST /v1/webhooks/whatsapp` | publik (HMAC `X-Hub-Signature-256`) | Status pengiriman WhatsApp — §8.1 |
| `GET /v1/notifications/preferences` | login / publik (lihat kode) | — |
| `PUT /v1/notifications/preferences` | login / publik (lihat kode) | — |

### 13.platform

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/platform/integrations` | login / publik (lihat kode) | — |
| `PUT /v1/admin/platform/integrations/:kind` | login / publik (lihat kode) | — |
| `DELETE /v1/admin/platform/integrations/:kind` | login / publik (lihat kode) | — |
| `POST /v1/admin/platform/integrations/:kind/test` | Super Admin | Email: kirim uji; payment: cek kredensial; whatsapp: uji koneksi / pesan uji — §8.1 |
| `POST /v1/admin/platform/integrations/storage/test` | Super Admin | Probe bucket (PUT/HEAD/GET/DELETE + presign) — §8.2 |
| `GET /v1/admin/platform/integrations/whatsapp/delivery` | Super Admin | Ringkasan status pengiriman 24 jam — §8.1 |

### 13.ticketing

| Endpoint | Akses | Catatan |
|---|---|---|
| `GET /v1/admin/reports/ticketing` | Super Admin | — |
