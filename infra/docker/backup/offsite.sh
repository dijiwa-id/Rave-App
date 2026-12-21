#!/bin/sh
# Salinan OFF-SITE dump database RAVE (docs/DEPLOYMENT.md §Backup & pemulihan).
#
# Dijalankan oleh service `backup-offsite` di docker-compose.prod.yml (image rclone/rclone, busybox sh).
#   offsite.sh loop   # default: sinkron tiap BACKUP_OFFSITE_INTERVAL_HOURS jam (service jalan terus)
#   offsite.sh once   # satu kali; keluar ≠ 0 bila gagal (scripts/prod.sh backup / cron host)
#
# Desain (sengaja sederhana):
# - Produsen dump tetap SATU: service platform (Super Admin → Platform → Backup) menulis
#   /data/backups/rave-<stamp>-<id>.sql.gz ke volume `storage`. Sidecar ini hanya MEMBACA volume itu (:ro),
#   jadi tidak ada pg_dump kedua yang bersaing koneksi/IO, dan retensi lokal tetap diatur platform.
# - Satu image (rclone) untuk semua tujuan: `dir` cukup cp, sedangkan `s3`/`rclone` memakai rclone yang
#   mendukung S3 (AWS/R2/Wasabi/MinIO/GCS-interop), B2, SFTP, dst. tanpa image/awscli terpisah.
# - Setiap dump disertai <file>.sha256 (format `sha256sum -c`) dan diuji `gzip -t` sebelum dikirim.
#   File yang sudah ada di tujuan tidak dikirim ulang (nama file unik per backup).
# - Retensi off-site (BACKUP_OFFSITE_KEEP_DAYS) hanya dijalankan bila sinkron berhasil DAN dump terbaru
#   masih segar — agar backup lama tidak terhapus habis ketika produksi dump sedang macet.
#
# Env:
#   BACKUP_OFFSITE              none | dir | s3 | rclone            (default none → hanya peringatan)
#   BACKUP_OFFSITE_DIR          (dir)    path host disk kedua/NAS; di container dipasang di /offsite
#   BACKUP_S3_URI               (s3)     s3://bucket/prefix — kredensial via RCLONE_S3_* (lihat .env.production.example)
#   BACKUP_RCLONE_REMOTE        (rclone) remote:path — remote didefinisikan via RCLONE_CONFIG_<NAMA>_* di env
#   BACKUP_OFFSITE_KEEP_DAYS    retensi off-site dalam hari (default 30; 0 = jangan pernah hapus)
#   BACKUP_OFFSITE_INTERVAL_HOURS  jeda antar-sinkron mode loop (default 6)
#   BACKUP_MAX_AGE_HOURS        dump terbaru lebih tua dari ini = GAGAL (default 30; jadwal platform default 24 jam)
#   BACKUP_OFFSITE_STORAGE      1 = sinkronkan juga berkas volume storage (upload audio, PDF kontrak, branding);
#                               default 0 → perilaku lama (hanya dump DB). Diabaikan bila BACKUP_OFFSITE=none.
#   BACKUP_STORAGE_TRANSFERS    rclone --transfers (default 2)   — batasi RAM/IO di VPS 2 GB
#   BACKUP_STORAGE_CHECKERS     rclone --checkers  (default 4)
#   BACKUP_STORAGE_BWLIMIT      rclone --bwlimit, mis. 2M atau "08:00,512k 23:00,off" (default kosong = tanpa batas)
#   BACKUP_STORAGE_MAX_DELETE   batas berkas yang boleh dihapus/dipindah ke _trash per sinkron (default 500; -1 = tanpa batas)
#   BACKUP_STORAGE_SRC_DIR      akar volume storage di container (default /data)
#   BACKUP_INVOICES_SRC_DIR     akar volume invoice PDF di container (default /invoices; dipasang :ro TERPISAH dari /data —
#                               bukan mount bersarang). Dicerminkan ke <tujuan>/storage/current/invoices. Tidak ada = dilewati.
#
# Sinkron storage (BACKUP_OFFSITE_STORAGE=1):
#   <tujuan>/storage/current/…         cermin volume storage (tanpa backups/ — sudah ada sebagai dump — dan live/ — HLS sementara)
#   <tujuan>/storage/current/invoices/ cermin volume `invoices` (sumber /invoices) — disinkron TERPISAH; folder invoices/ di volume
#                                      storage (sisa mountpoint lama) diabaikan agar tidak bentrok. Versi lama/terhapus → _trash/<stempel>/invoices/.
#   <tujuan>/storage/_trash/<stempel>/ berkas yang DIHAPUS atau DITIMPA di sumber dipindah ke sini (rclone --backup-dir),
#                                      bukan dibuang; dibersihkan setelah BACKUP_OFFSITE_KEEP_DAYS hari (0 = selamanya).
#   Penjaga: sumber kosong padahal tujuan berisi → ditolak (volume belum terpasang?), tidak menghapus apa pun.
# Pemulihan (di dalam container / dengan env RCLONE_* sama):
#   offsite.sh list-trash                         daftar stempel berkas terhapus/tertimpa
#   offsite.sh restore-storage <dir>              salin seluruh storage/current ke <dir>
#   offsite.sh restore-trash <stempel> <dir>      salin satu batch berkas terhapus/tertimpa ke <dir>
set -u

SRC="${BACKUP_SRC_DIR:-/data/backups}"
MODE="${BACKUP_OFFSITE:-none}"
KEEP_DAYS="${BACKUP_OFFSITE_KEEP_DAYS:-30}"
INTERVAL_H="${BACKUP_OFFSITE_INTERVAL_HOURS:-6}"
MAX_AGE_H="${BACKUP_MAX_AGE_HOURS:-30}"
WORK="${TMPDIR:-/tmp}/rave-offsite"
STORAGE_ON="${BACKUP_OFFSITE_STORAGE:-0}"
STORAGE_SRC="${BACKUP_STORAGE_SRC_DIR:-/data}"
INVOICES_SRC="${BACKUP_INVOICES_SRC_DIR:-/invoices}"
TRANSFERS="${BACKUP_STORAGE_TRANSFERS:-2}"
CHECKERS="${BACKUP_STORAGE_CHECKERS:-4}"
BWLIMIT="${BACKUP_STORAGE_BWLIMIT:-}"
MAX_DELETE="${BACKUP_STORAGE_MAX_DELETE:-500}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [backup-offsite] $*"; }

# Tujuan dalam notasi rclone (path lokal untuk mode dir).
dest() {
  case "$MODE" in
    dir) echo /offsite ;;
    s3) echo ":s3:${BACKUP_S3_URI#s3://}" ;;
    rclone) echo "$BACKUP_RCLONE_REMOTE" ;;
  esac
}

check_config() {
  case "$MODE" in
    dir)
      [ -n "${BACKUP_OFFSITE_DIR:-}" ] || { log "GAGAL: BACKUP_OFFSITE=dir tetapi BACKUP_OFFSITE_DIR kosong"; return 1; }
      [ -d /offsite ] && [ -w /offsite ] || { log "GAGAL: /offsite (BACKUP_OFFSITE_DIR) tidak bisa ditulis"; return 1; } ;;
    s3)
      case "${BACKUP_S3_URI:-}" in s3://?*) ;; *) log "GAGAL: BACKUP_S3_URI harus berbentuk s3://bucket/prefix"; return 1 ;; esac ;;
    rclone)
      case "${BACKUP_RCLONE_REMOTE:-}" in ?*:*) ;; *) log "GAGAL: BACKUP_RCLONE_REMOTE harus berbentuk remote:path"; return 1 ;; esac ;;
    *) log "GAGAL: BACKUP_OFFSITE='$MODE' tidak dikenal (none|dir|s3|rclone)"; return 1 ;;
  esac
}

# Sudah ada di tujuan? (nama file unik per backup, jadi cukup cek keberadaan + .sha256)
exists_remote() {
  if [ "$MODE" = dir ]; then [ -f "/offsite/$1" ] && [ -f "/offsite/$1.sha256" ]
  else rclone lsf "$(dest)" --max-depth 1 --include "$1.sha256" 2>/dev/null | grep -qx "$1.sha256"; fi
}

push() { # $1 = path lokal → tujuan
  if [ "$MODE" = dir ]; then
    cp "$1" "/offsite/.$(basename "$1").part" && mv "/offsite/.$(basename "$1").part" "/offsite/$(basename "$1")"
  else
    # rclone copyto memverifikasi ukuran + hash bawaan backend (MD5/ETag S3) setelah upload.
    rclone copyto --retries 3 --low-level-retries 10 "$1" "$(dest)/$(basename "$1")"
  fi
}

prune() {
  [ "$KEEP_DAYS" -gt 0 ] 2>/dev/null || { log "retensi off-site nonaktif (BACKUP_OFFSITE_KEEP_DAYS=$KEEP_DAYS)"; return 0; }
  if [ "$MODE" = dir ]; then
    n=$(find /offsite -maxdepth 1 -type f -name 'rave-*.sql.gz*' -mtime +"$KEEP_DAYS" | wc -l)
    find /offsite -maxdepth 1 -type f -name 'rave-*.sql.gz*' -mtime +"$KEEP_DAYS" -delete || return 1
    log "retensi: $n file > $KEEP_DAYS hari dihapus dari tujuan"
  else
    rclone delete "$(dest)" --max-depth 1 --min-age "${KEEP_DAYS}d" --include 'rave-*.sql.gz' --include 'rave-*.sql.gz.sha256' || return 1
    log "retensi: file > $KEEP_DAYS hari dihapus dari tujuan"
  fi
}

sync_db() {
  if [ "$MODE" = none ]; then
    log "PERINGATAN: BACKUP_OFFSITE=none — dump hanya ada di volume lokal (go-live P0 #5). Set dir|s3|rclone."
    return 0
  fi
  check_config || return 1
  [ -d "$SRC" ] || { log "GAGAL: direktori sumber $SRC tidak ada (volume storage terpasang?)"; return 1; }
  mkdir -p "$WORK" || return 1

  # ls -t: terbaru dulu; nama rave-*.sql.gz dibuat service platform (services/platform/src/backups.ts).
  files=$(cd "$SRC" && ls -t rave-*.sql.gz 2>/dev/null)
  [ -n "$files" ] || { log "GAGAL: belum ada dump di $SRC — cek Platform → Backup (storage.backup_enabled)"; return 1; }
  newest=$(echo "$files" | head -1)
  age_h=$(( ($(date +%s) - $(date -r "$SRC/$newest" +%s)) / 3600 ))
  fresh=1
  if [ "$age_h" -ge "$MAX_AGE_H" ]; then
    fresh=0
    log "GAGAL: dump terbaru $newest berumur ${age_h} jam (≥ BACKUP_MAX_AGE_HOURS=$MAX_AGE_H) — jadwal backup platform macet?"
  fi

  sent=0; skipped=0; failed=0
  for f in $files; do
    if exists_remote "$f"; then skipped=$((skipped + 1)); continue; fi
    # Lewati file yang masih ditulis (pg_dump berjalan): umur < 2 menit.
    if [ $(( $(date +%s) - $(date -r "$SRC/$f" +%s) )) -lt 120 ]; then log "lewati $f (masih ditulis?)"; continue; fi
    if ! gzip -t "$SRC/$f" 2>/dev/null; then log "GAGAL: $f rusak (gzip -t) — tidak dikirim"; failed=$((failed + 1)); continue; fi
    (cd "$SRC" && sha256sum "$f") > "$WORK/$f.sha256" || { failed=$((failed + 1)); continue; }
    # Dump dulu, .sha256 terakhir: keberadaan .sha256 di tujuan = salinan lengkap.
    if push "$SRC/$f" && push "$WORK/$f.sha256"; then
      if [ "$MODE" = dir ] && ! (cd /offsite && sha256sum -c -s "$f.sha256"); then
        log "GAGAL: checksum salinan $f di tujuan tidak cocok"; rm -f "/offsite/$f.sha256"; failed=$((failed + 1)); continue
      fi
      sent=$((sent + 1)); log "terkirim $f ($(wc -c < "$SRC/$f") byte, sha256 $(cut -d' ' -f1 "$WORK/$f.sha256"))"
    else
      log "GAGAL: kirim $f ke $MODE"; failed=$((failed + 1))
    fi
    rm -f "$WORK/$f.sha256"
  done

  if [ "$failed" -gt 0 ] || [ "$fresh" -eq 0 ]; then
    log "GAGAL: sinkron $MODE selesai dengan masalah (terkirim=$sent sudah-ada=$skipped gagal=$failed, terbaru=$newest ${age_h} jam) — retensi dilewati"
    return 1
  fi
  prune || { log "GAGAL: retensi off-site"; return 1; }
  log "OK: sinkron $MODE (terkirim=$sent sudah-ada=$skipped, terbaru=$newest ${age_h} jam)"
}

# ---------- Sinkron volume storage (BACKUP_OFFSITE_STORAGE=1) ----------
st_current() { echo "$(dest)/storage/current"; }
st_trash() { echo "$(dest)/storage/_trash"; }

# rclone dengan batas sumber daya + berkas yang tidak ikut (dump sudah dikirim terpisah; live/ = HLS sementara).
# Argumen disusun lewat "$@" (tanpa word-splitting) agar pola glob tidak ter-expand shell.
# /invoices/** dikecualikan di kedua sisi: current/invoices dikelola sync_invoices (sumber terpisah) dan TIDAK dihapus oleh sync ini.
st_rclone() {
  cmd=$1; shift
  set -- "$cmd" "$@" --exclude '/backups/**' --exclude '/live/**' --exclude '/invoices/**' --exclude '/.demo-*' --exclude '*.part' --exclude '*.tmp' \
    --min-age 2m --transfers "$TRANSFERS" --checkers "$CHECKERS" --retries 3 --low-level-retries 10
  [ -z "$BWLIMIT" ] || set -- "$@" --bwlimit "$BWLIMIT"
  rclone "$@"
}

# Sama seperti st_rclone, untuk volume invoices (akar sumber = isi invoices/ di cermin; tanpa pengecualian direktori).
inv_rclone() {
  cmd=$1; shift
  set -- "$cmd" "$@" --exclude '*.part' --exclude '*.tmp' \
    --min-age 2m --transfers "$TRANSFERS" --checkers "$CHECKERS" --retries 3 --low-level-retries 10
  [ -z "$BWLIMIT" ] || set -- "$@" --bwlimit "$BWLIMIT"
  rclone "$@"
}

prune_trash() {
  [ "$KEEP_DAYS" -gt 0 ] 2>/dev/null || { log "retensi _trash nonaktif (BACKUP_OFFSITE_KEEP_DAYS=$KEEP_DAYS)"; return 0; }
  cutoff=$(date -u -d "@$(( $(date +%s) - KEEP_DAYS * 86400 ))" +%Y%m%dT%H%M%SZ) || return 1
  removed=0
  for d in $(rclone lsf "$(st_trash)" --dirs-only 2>/dev/null | tr -d /); do
    # Stempel batch = waktu penghapusan (bukan mtime berkas), jadi berkas lama yang baru dihapus tetap bertahan KEEP_DAYS.
    case "$d" in [0-9]*T[0-9]*Z) ;; *) continue ;; esac
    # Bandingkan sebagai angka (POSIX): `[ a \< b ]` tidak dijamin ada di busybox ash.
    if [ "$(echo "$d" | tr -d TZ)" -lt "$(echo "$cutoff" | tr -d TZ)" ] 2>/dev/null; then rclone purge "$(st_trash)/$d" || return 1; removed=$((removed + 1)); fi
  done
  log "retensi _trash: $removed batch > $KEEP_DAYS hari dihapus"
}

# Invoice PDF (volume `invoices`, dipasang di /invoices) → <tujuan>/storage/current/invoices. Penjaga sama dengan storage:
# sumber kosong padahal tujuan berisi = ditolak; --max-delete; berkas terhapus/tertimpa → _trash/<stempel>/invoices.
sync_invoices() { # $1 = stempel batch
  if [ ! -d "$INVOICES_SRC" ]; then
    log "PERINGATAN: $INVOICES_SRC tidak terpasang — invoice tidak dicerminkan (current/invoices dibiarkan)"
    return 0
  fi
  isrc_n=$(inv_rclone lsf "$INVOICES_SRC" -R --files-only 2>/dev/null | head -1 | wc -l)
  idst_n=$(rclone lsf "$(st_current)/invoices" -R --files-only 2>/dev/null | head -1 | wc -l)
  if [ "$isrc_n" -eq 0 ] && [ "$idst_n" -gt 0 ]; then
    log "GAGAL: invoices sumber kosong tetapi salinan off-site berisi — ditolak (volume salah pasang?), tidak ada yang dihapus"
    return 1
  fi
  if ! inv_rclone sync "$INVOICES_SRC" "$(st_current)/invoices" --backup-dir "$(st_trash)/$1/invoices" --max-delete "$MAX_DELETE" --stats-one-line --stats 0 -v 2>"$WORK/invoices.log"; then
    tail -n 5 "$WORK/invoices.log" | sed 's/^/    /'
    log "GAGAL: rclone sync invoices ke $MODE"
    return 1
  fi
  if ! inv_rclone check "$INVOICES_SRC" "$(st_current)/invoices" --one-way --size-only 2>"$WORK/invoices-check.log"; then
    tail -n 5 "$WORK/invoices-check.log" | sed 's/^/    /'
    log "GAGAL: verifikasi invoices off-site (ukuran) tidak cocok"
    return 1
  fi
}

sync_storage() {
  check_config || return 1
  [ -d "$STORAGE_SRC" ] || { log "GAGAL: $STORAGE_SRC tidak ada (volume storage terpasang?)"; return 1; }
  # Hitung dengan filter yang SAMA dengan sync (bukan find): sumber yang hanya berisi berkas terkecualikan (*.tmp, .demo-*) atau
  # berkas < 2 menit tetap dianggap kosong, sehingga sync tidak bisa mengosongkan current/ lewat celah itu.
  src_n=$(st_rclone lsf "$STORAGE_SRC" -R --files-only 2>/dev/null | head -1 | wc -l)
  dst_n=$(rclone lsf "$(st_current)" -R --files-only 2>/dev/null | head -1 | wc -l)
  if [ "$src_n" -eq 0 ] && [ "$dst_n" -gt 0 ]; then
    log "GAGAL: storage sumber kosong tetapi salinan off-site berisi — ditolak (volume salah pasang?), tidak ada yang dihapus"
    return 1
  fi
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  t0=$(date +%s)
  # --max-delete: sumber yang sebagian hilang (volume salah pasang) tidak boleh memindahkan cermin secara massal ke _trash;
  # bila terlampaui rclone berhenti dengan galat → dilaporkan GAGAL, bukan OK. Penghapusan besar yang disengaja: naikkan sementara.
  if ! st_rclone sync "$STORAGE_SRC" "$(st_current)" --backup-dir "$(st_trash)/$stamp" --max-delete "$MAX_DELETE" --stats-one-line --stats 0 -v 2>"$WORK/storage.log"; then
    tail -n 5 "$WORK/storage.log" | sed 's/^/    /'
    log "GAGAL: rclone sync storage ke $MODE"
    return 1
  fi
  sync_invoices "$stamp" || return 1
  # Verifikasi: setiap berkas sumber ada di tujuan dengan ukuran sama (hash penuh = mahal untuk audio besar tiap interval).
  if ! st_rclone check "$STORAGE_SRC" "$(st_current)" --one-way --size-only 2>"$WORK/storage-check.log"; then
    tail -n 5 "$WORK/storage-check.log" | sed 's/^/    /'
    log "GAGAL: verifikasi storage off-site (ukuran) tidak cocok"
    return 1
  fi
  files=$(rclone size "$(st_current)" --json 2>/dev/null | sed -n 's/.*"count":\([0-9]*\).*/\1/p')
  bytes=$(rclone size "$(st_current)" --json 2>/dev/null | sed -n 's/.*"bytes":\([0-9]*\).*/\1/p')
  vers=$(rclone size "$(st_trash)/$stamp" --json 2>/dev/null | sed -n 's/.*"count":\([0-9]*\).*/\1/p')
  prune_trash || { log "GAGAL: retensi _trash"; return 1; }
  log "OK: storage $MODE (${files:-?} berkas, ${bytes:-?} byte di tujuan; batch=$stamp berkas-versi-lama=${vers:-0}; $(( $(date +%s) - t0 )) dtk)"
}

sync_once() {
  rc=0
  sync_db || rc=1
  if [ "$STORAGE_ON" = 1 ]; then
    if [ "$MODE" = none ]; then
      log "PERINGATAN: BACKUP_OFFSITE_STORAGE=1 diabaikan karena BACKUP_OFFSITE=none"
    else
      mkdir -p "$WORK" || return 1
      sync_storage || rc=1
    fi
  fi
  return $rc
}

restore_cmds() {
  check_config || return 1
  case "$1" in
    list-trash) rclone lsf "$(st_trash)" --dirs-only | tr -d / ;;
    restore-storage)
      [ -n "${2:-}" ] || { echo "usage: $0 restore-storage <dir>" >&2; return 2; }
      mkdir -p "$2" && rclone copy "$(st_current)" "$2" --transfers "$TRANSFERS" --checkers "$CHECKERS" --retries 3 -v --stats-one-line --stats 0 ;;
    restore-trash)
      [ -n "${2:-}" ] && [ -n "${3:-}" ] || { echo "usage: $0 restore-trash <stempel> <dir>" >&2; return 2; }
      mkdir -p "$3" && rclone copy "$(st_trash)/$2" "$3" --transfers "$TRANSFERS" --checkers "$CHECKERS" --retries 3 -v --stats-one-line --stats 0 ;;
  esac
}

case "${1:-loop}" in
  once) sync_once; exit $? ;;
  list-trash|restore-storage|restore-trash) restore_cmds "$@"; exit $? ;;
  loop)
    log "mulai: mode=$MODE interval=${INTERVAL_H} jam retensi=${KEEP_DAYS} hari maks-umur=${MAX_AGE_H} jam"
    while :; do
      if sync_once; then sleep $((INTERVAL_H * 3600)); else sleep 1800; fi # gagal → coba lagi 30 menit
    done ;;
  *) echo "usage: $0 once|loop|list-trash|restore-storage <dir>|restore-trash <stempel> <dir>" >&2; exit 2 ;;
esac
