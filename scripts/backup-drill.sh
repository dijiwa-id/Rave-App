#!/usr/bin/env bash
# Drill backup off-site + pemulihan (DB + volume storage) — docs/DEPLOYMENT.md §Backup & pemulihan.
#
# Seluruhnya LOKAL dan sementara: tidak menyentuh stack produksi/dev. Memakai skrip yang sama dengan produksi
# (infra/docker/backup/offsite.sh, dijalankan dengan `sh`), target S3-compatible, dan scripts/backup-verify.sh.
#
#   DRILL_PG_URL=postgres://rave@127.0.0.1:55439/postgres bash scripts/backup-drill.sh
#
# Target S3 (pilih salah satu):
#   (default)               `rclone serve s3` lokal di direktori sementara (tanpa Docker; rclone harus ada di PATH,
#                           atau RCLONE_BIN=/path/ke/rclone)
#   DRILL_S3_ENDPOINT=http://127.0.0.1:9000 DRILL_S3_KEY=… DRILL_S3_SECRET=… [DRILL_S3_BUCKET=rave-drill]
#                           MinIO/S3 sungguhan (mis. container MinIO sementara; bucket harus sudah ada & kosong)
#
# Yang dibuktikan: (1) sinkron DB+storage lulus, live/ & backups/ tidak ikut sebagai storage, (2) berkas yang dihapus/
# ditimpa di sumber bisa dipulihkan dari _trash, (3) sumber kosong ditolak tanpa merusak salinan, (4) mode none tidak
# mengubah apa pun, (5) restore penuh dari off-site: sha256 → backup-verify (DB) → storage identik; waktu = RTO lokal.
# Keluar ≠ 0 bila ada langkah gagal. Semua berkas/DB sementara dihapus di akhir.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGURL="${DRILL_PG_URL:?set DRILL_PG_URL ke server Postgres uji (database apa pun, mis. .../postgres); DB sementara dibuat & dihapus}"
RC="${RCLONE_BIN:-$(command -v rclone || true)}"
[ -x "$RC" ] || { echo "rclone tidak ditemukan (PATH atau RCLONE_BIN)" >&2; exit 2; }
command -v psql >/dev/null && command -v pg_dump >/dev/null || { echo "psql/pg_dump tidak ada (source ~/.rave/env.sh)" >&2; exit 2; }

W="$(mktemp -d "${TMPDIR:-/tmp}/rave-drill.XXXXXX")"
BIN="$W/bin"; mkdir -p "$BIN"; ln -s "$RC" "$BIN/rclone"
SRCDB="rave_drill_src_$$"
SERVE_PID=""
fails=0
ok() { echo "  ✓ $*"; }
bad() { echo "  ✗ $*"; fails=$((fails + 1)); }
step() { echo; echo "== $*"; }
pgdb() { local base="${PGURL%%\?*}"; echo "${base%/*}/$1"; }
cleanup() {
  [ -z "$SERVE_PID" ] || kill "$SERVE_PID" 2>/dev/null || true
  psql -X -q "$PGURL" -c "DROP DATABASE IF EXISTS \"$SRCDB\" WITH (FORCE)" >/dev/null 2>&1 || true
  rm -rf "$W"
  echo; echo "→ berkas & DB sementara drill dihapus"
}
trap cleanup EXIT

# ---------- target S3 ----------
if [ -n "${DRILL_S3_ENDPOINT:-}" ]; then
  EP="$DRILL_S3_ENDPOINT" KEY="${DRILL_S3_KEY:?}" SEC="${DRILL_S3_SECRET:?}" BUCKET="${DRILL_S3_BUCKET:-rave-drill}"
  TARGET_DESC="S3 sungguhan $EP"
else
  PORT=$((20000 + RANDOM % 20000)); KEY=drillkey SEC=drillsecret0123456789 BUCKET=rave-drill
  mkdir -p "$W/s3/$BUCKET"
  "$RC" serve s3 "$W/s3" --addr "127.0.0.1:$PORT" --auth-key "$KEY,$SEC" >"$W/serve.log" 2>&1 &
  SERVE_PID=$!
  EP="http://127.0.0.1:$PORT"
  TARGET_DESC="rclone serve s3 lokal $EP"
  for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break; sleep 0.1; done
fi
export RCLONE_S3_PROVIDER=Other RCLONE_S3_ENDPOINT="$EP" RCLONE_S3_ACCESS_KEY_ID="$KEY" RCLONE_S3_SECRET_ACCESS_KEY="$SEC" RCLONE_S3_REGION=us-east-1
export PATH="$BIN:$PATH" RCLONE_CONFIG="$W/rclone.conf"; : > "$W/rclone.conf"
echo "Drill backup off-site RAVE — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "  target : $TARGET_DESC (bucket $BUCKET, prefix drill)"
echo "  rclone : $("$RC" version | head -1)"

# ---------- sumber: DB contoh + volume storage contoh ----------
step "0. Siapkan sumber (DB contoh + volume storage contoh)"
psql -X -q "$PGURL" -c "CREATE DATABASE \"$SRCDB\""
psql -X -q -v ON_ERROR_STOP=1 "$(pgdb "$SRCDB")" >/dev/null <<'SQL'
CREATE SCHEMA iam; CREATE SCHEMA finance; CREATE SCHEMA catalog; CREATE SCHEMA library; CREATE SCHEMA playback; CREATE SCHEMA booking;
CREATE SCHEMA ticketing; CREATE SCHEMA notify; CREATE SCHEMA platform; CREATE SCHEMA live; CREATE SCHEMA ads; CREATE SCHEMA bus;
CREATE TABLE iam._migrations(id text); INSERT INTO iam._migrations VALUES ('001');
CREATE TABLE iam.users(id serial primary key, email text); INSERT INTO iam.users(email) SELECT 'u'||g||'@example.test' FROM generate_series(1,500) g;
CREATE TABLE catalog.tracks(id serial primary key, title text); INSERT INTO catalog.tracks(title) SELECT 'track '||g FROM generate_series(1,200) g;
CREATE TABLE finance.ledger_transactions(id serial primary key);
CREATE TABLE finance.ledger_entries(id serial primary key, txn_id int references finance.ledger_transactions(id), side text, amount bigint);
INSERT INTO finance.ledger_transactions SELECT g FROM generate_series(1,100) g;
INSERT INTO finance.ledger_entries(txn_id,side,amount) SELECT g,'DEBIT',1000*g FROM generate_series(1,100) g;
INSERT INTO finance.ledger_entries(txn_id,side,amount) SELECT g,'CREDIT',1000*g FROM generate_series(1,100) g;
SQL
S="$W/storage"; mkdir -p "$S/backups" "$S/uploads/audio" "$S/contracts" "$S/live/abc" "$S/branding"
head -c 3000000 /dev/urandom > "$S/uploads/audio/master-1.wav"
head -c 1500000 /dev/urandom > "$S/uploads/audio/master-2.wav"
printf 'kontrak v1\n' > "$S/contracts/k-001.pdf"
printf 'logo\n' > "$S/branding/logo.png"
# Volume invoices = sumber TERPISAH (di produksi dipasang di /invoices, bukan di dalam storage); tujuan: storage/current/invoices/
INV="$W/invoices"; mkdir -p "$INV/inv-1"; printf 'pdf invoice 1\n' > "$INV/inv-1/aaa.pdf"
head -c 100000 /dev/urandom > "$S/live/abc/seg1.ts"             # HLS sementara: tidak boleh ikut
STAMP="$(date -u +%Y%m%d-%H%M%S)"; DUMP="rave-$STAMP-drill0001.sql.gz"
pg_dump --dbname "$(pgdb "$SRCDB")" --no-owner --no-privileges --format=plain | gzip -6 > "$S/backups/$DUMP"
find "$S" "$INV" -type f -exec touch -d '10 minutes ago' {} +           # lewati penjaga "masih ditulis" (2 menit)
src_sha() { { (cd "$S" && find . -type f ! -path './backups/*' ! -path './live/*' ! -path './invoices/*' -print0 | xargs -0 sha256sum)
  (cd "$INV" && find . -type f -print0 | xargs -0 sha256sum | sed 's# \./# ./invoices/#'); } | sort -k2; }
src_sha > "$W/src.sha"
echo "  dump $DUMP + $(wc -l < "$W/src.sha") berkas storage"

OFF="$ROOT/infra/docker/backup/offsite.sh"
run_off() { # $1.. = argumen; env sinkron via variabel di pemanggil
  env BACKUP_SRC_DIR="$S/backups" BACKUP_STORAGE_SRC_DIR="$S" BACKUP_INVOICES_SRC_DIR="$INV" TMPDIR="$W" BACKUP_MAX_AGE_HOURS=30 "$@"
}
S3ENV=(BACKUP_OFFSITE=s3 BACKUP_S3_URI="s3://$BUCKET/drill" BACKUP_OFFSITE_STORAGE=1 BACKUP_OFFSITE_KEEP_DAYS=30)
rcl() { "$RC" "$@"; }
R="s3://$BUCKET/drill"; Rr=":s3:$BUCKET/drill"

# ---------- 1. sinkron pertama ----------
step "1. Sinkron pertama (DB + storage) dengan sh ($(readlink -f "$(command -v sh)" | xargs basename))"
if run_off "${S3ENV[@]}" sh "$OFF" once; then ok "offsite.sh once keluar 0"; else bad "offsite.sh once gagal"; fi
rcl lsf "$Rr" --max-depth 1 | grep -qx "$DUMP" && rcl lsf "$Rr" --max-depth 1 | grep -qx "$DUMP.sha256" && ok "dump + .sha256 ada di tujuan" || bad "dump/.sha256 tidak ada di tujuan"
rcl lsf "$Rr/storage/current" -R --files-only | sort > "$W/cur.lst"
for f in uploads/audio/master-1.wav uploads/audio/master-2.wav contracts/k-001.pdf branding/logo.png; do grep -qx "$f" "$W/cur.lst" && ok "storage/current/$f" || bad "$f tidak tersalin"; done
grep -qx 'invoices/inv-1/aaa.pdf' "$W/cur.lst" && ok "storage/current/invoices/inv-1/aaa.pdf (volume invoices terpisah)" || bad "invoice tidak tersalin"
grep -q '^live/' "$W/cur.lst" && bad "live/ ikut tersalin" || ok "live/ tidak ikut"
grep -q '^backups/' "$W/cur.lst" && bad "backups/ ikut tersalin ke storage/current" || ok "backups/ tidak diduplikasi ke storage/current"

# ---------- 2. hapus + timpa di sumber → pulih dari _trash ----------
step "2. Hapus & timpa berkas di sumber, sinkron ulang"
rm "$S/contracts/k-001.pdf"
printf 'logo v2\n' > "$S/branding/logo.png"; touch -d '9 minutes ago' "$S/branding/logo.png"
sleep 1
if run_off "${S3ENV[@]}" sh "$OFF" once; then ok "sinkron ke-2 keluar 0"; else bad "sinkron ke-2 gagal"; fi
rcl lsf "$Rr/storage/current" -R --files-only | grep -qx 'contracts/k-001.pdf' && bad "berkas terhapus masih di current" || ok "k-001.pdf hilang dari current (cermin)"
TR="$(run_off "${S3ENV[@]}" sh "$OFF" list-trash | tail -1)"
[ -n "$TR" ] && ok "batch _trash: $TR" || bad "tidak ada batch _trash"
run_off "${S3ENV[@]}" sh "$OFF" restore-trash "$TR" "$W/trash-restore" >/dev/null 2>&1 || bad "restore-trash gagal"
[ "$(cat "$W/trash-restore/contracts/k-001.pdf" 2>/dev/null)" = 'kontrak v1' ] && ok "k-001.pdf (terhapus) pulih dari _trash, isi sama" || bad "k-001.pdf tidak pulih"
[ "$(cat "$W/trash-restore/branding/logo.png" 2>/dev/null)" = 'logo' ] && ok "logo.png versi lama (tertimpa) pulih dari _trash" || bad "versi lama logo.png tidak pulih"
# sumber saat ini (tanpa k-001.pdf) = pembanding restore penuh di langkah 5
src_sha > "$W/src.sha"

# ---------- 3. penjaga sumber kosong ----------
step "3. Penjaga: volume sumber kosong tidak boleh menghapus salinan"
mkdir -p "$W/empty"
if env BACKUP_SRC_DIR="$S/backups" BACKUP_STORAGE_SRC_DIR="$W/empty" TMPDIR="$W" "${S3ENV[@]}" sh "$OFF" once >"$W/guard.log" 2>&1; then bad "sumber kosong TIDAK ditolak"; else grep -q 'ditolak' "$W/guard.log" && ok "ditolak (keluar ≠ 0, pesan 'ditolak')" || bad "keluar ≠ 0 tetapi bukan karena penjaga"; fi
[ "$(rcl lsf "$Rr/storage/current" -R --files-only | wc -l)" -ge 3 ] && ok "salinan off-site utuh" || bad "salinan off-site rusak"
# sumber yang hanya berisi berkas terkecualikan (*.tmp) juga dianggap kosong
mkdir -p "$W/empty2" && printf 'x' > "$W/empty2/partial.tmp"
if env BACKUP_SRC_DIR="$S/backups" BACKUP_STORAGE_SRC_DIR="$W/empty2" TMPDIR="$W" "${S3ENV[@]}" sh "$OFF" once >"$W/guard2.log" 2>&1; then bad "sumber hanya-berkas-terkecualikan TIDAK ditolak"; else grep -q 'ditolak' "$W/guard2.log" && ok "sumber berisi hanya *.tmp ditolak" || bad "ditolak bukan karena penjaga"; fi
[ "$(rcl lsf "$Rr/storage/current" -R --files-only | wc -l)" -ge 3 ] && ok "salinan off-site tetap utuh" || bad "salinan off-site rusak (celah penjaga)"

# ---------- 4. mode none ----------
step "4. Mode none aman (BACKUP_OFFSITE_STORAGE=1 diabaikan)"
mkdir -p "$W/none-tmp"
if env BACKUP_SRC_DIR="$S/backups" BACKUP_STORAGE_SRC_DIR="$S" TMPDIR="$W/none-tmp" BACKUP_OFFSITE=none BACKUP_OFFSITE_STORAGE=1 sh "$OFF" once >"$W/none.log" 2>&1; then ok "none keluar 0"; else bad "none gagal"; fi
grep -q 'PERINGATAN' "$W/none.log" && ok "peringatan dicatat" || bad "tanpa peringatan"
[ -z "$(ls -A "$W/none-tmp")" ] && ok "tidak ada berkas kerja dibuat" || bad "mode none membuat berkas"
env BACKUP_SRC_DIR="$S/backups" BACKUP_STORAGE_SRC_DIR="$S" TMPDIR="$W/none-tmp" BACKUP_OFFSITE=none sh "$OFF" once >/dev/null 2>&1 && ok "none tanpa flag storage juga keluar 0" || bad "none (tanpa flag) gagal"

# ---------- 5. restore penuh dari off-site (RTO) ----------
step "5. Restore penuh dari off-site (DB + storage) — mengukur RTO lokal"
T0=$SECONDS; T0N=$(date +%s.%N)
mkdir -p "$W/restore/db" "$W/restore/storage"
rcl copy "$Rr" "$W/restore/db" --max-depth 1 --include 'rave-*.sql.gz*' >/dev/null
T1=$(date +%s.%N)
( cd "$W/restore/db" && sha256sum -c "$DUMP.sha256" >/dev/null ) && ok "sha256 dump off-site cocok" || bad "sha256 dump off-site TIDAK cocok"
VOUT="$(bash "$ROOT/scripts/backup-verify.sh" --url "$PGURL" --file "$W/restore/db/$DUMP" 2>&1)" && ok "backup-verify: Uji pemulihan LOLOS" || { bad "backup-verify GAGAL"; echo "$VOUT" | tail -n 15; }
T2=$(date +%s.%N)
run_off "${S3ENV[@]}" sh "$OFF" restore-storage "$W/restore/storage" >/dev/null 2>&1 || bad "restore-storage gagal"
T3=$(date +%s.%N)
(cd "$W/restore/storage" && find . -type f -print0 | xargs -0 sha256sum | sort -k2) > "$W/rest.sha"
diff -q "$W/src.sha" "$W/rest.sha" >/dev/null && ok "storage terpulihkan identik ($(wc -l < "$W/rest.sha") berkas, sha256 semua cocok)" || { bad "storage hasil restore berbeda dari sumber"; diff "$W/src.sha" "$W/rest.sha" | head; }
tot() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.1f", b-a}'; }
RTO_DB="$(tot "$T0N" "$T2")" RTO_ST="$(tot "$T2" "$T3")" RTO_ALL="$(tot "$T0N" "$T3")"
echo "     unduh dump: $(tot "$T0N" "$T1") dtk | verifikasi+restore DB: $(tot "$T1" "$T2") dtk | restore storage: $RTO_ST dtk"
echo "     RTO LOKAL (DB $RTO_DB dtk, storage $RTO_ST dtk, total $RTO_ALL dtk) untuk $(du -sh "$W/restore" | cut -f1) data"

echo
if [ "$fails" -gt 0 ]; then echo "Drill GAGAL: $fails pemeriksaan gagal."; exit 1; fi
echo "Drill LOLOS — RTO lokal total ${RTO_ALL} dtk"
