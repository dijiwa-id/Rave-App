#!/bin/sh
# Entrypoint Vector (profil "logging", #37, ADR-0007). Tugas, semuanya tanpa docker.sock:
#  1. Discovery: hanya container berlabel proyek compose ini (LOG_COMPOSE_PROJECT, bawaan "rave") dan service di LOG_SERVICES
#     yang didaftarkan sebagai symlink /tmp/rave-logs/<service>__<id12>.log -> berkas json-file Docker. Log container lain di host
#     (mis. Danantrex) tidak pernah dibuka: hanya label config.v2.json yang diperiksa.
#  2. Retensi: NDJSON harian (/var/log/rave/YYYY-MM-DD) dikompres setelah 2 hari, dihapus > LOG_RETENTION_DAYS atau bila total > LOG_MAX_MB.
#  3. Garam hash email (LOG_SCRUB_SALT) acak per start bila tidak diisi.
set -eu
umask 077
PROJECT="${LOG_COMPOSE_PROJECT:-rave}"
SERVICES=" ${LOG_SERVICES:-gateway iam catalog library playback booking finance ticketing notification platform live ads} "
RETENTION_DAYS="${LOG_RETENTION_DAYS:-7}"
MAX_MB="${LOG_MAX_MB:-512}"
CONTAINERS=/var/lib/docker/containers
LINKS=/tmp/rave-logs
OUT=/var/log/rave
mkdir -p "$LINKS" "$OUT"

if [ -z "${LOG_SCRUB_SALT:-}" ]; then
  LOG_SCRUB_SALT="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi
export LOG_SCRUB_SALT

discover() {
  for cfg in "$CONTAINERS"/*/config.v2.json; do
    [ -f "$cfg" ] || continue
    grep -q "\"com.docker.compose.project\":\"$PROJECT\"" "$cfg" 2>/dev/null || continue
    grep -q '"com.docker.compose.oneoff":"True"' "$cfg" 2>/dev/null && continue
    svc="$(grep -o '"com.docker.compose.service":"[a-z0-9-]*"' "$cfg" | head -n1 | cut -d'"' -f4)"
    case "$SERVICES" in *" $svc "*) ;; *) continue ;; esac
    id="$(basename "$(dirname "$cfg")")"
    target="$CONTAINERS/$id/$id-json.log"
    link="$LINKS/${svc}__$(printf '%s' "$id" | cut -c1-12).log"
    [ -e "$target" ] && { [ -L "$link" ] || ln -s "$target" "$link"; }
  done
  # Bersihkan symlink yatim (container dihapus/di-recreate).
  for link in "$LINKS"/*.log; do
    [ -L "$link" ] || continue
    [ -e "$link" ] || rm -f "$link"
  done
}

# lt A B: A < B (string, format YYYY-MM-DD).
lt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort | head -n1)" = "$1" ]; }
epoch_day() { date -u -d "@$(( $(date -u +%s) - $1 * 86400 ))" +%F; }

sweep() {
  today="$(date -u +%F)"
  compress_before="$(epoch_day 2)"
  delete_before="$(epoch_day "$RETENTION_DAYS")"
  for dir in "$OUT"/????-??-??; do
    [ -d "$dir" ] || continue
    day="$(basename "$dir")"
    if lt "$day" "$delete_before"; then rm -rf "$dir"; echo "retensi: hapus $day"; continue; fi
    if lt "$day" "$compress_before"; then
      for f in "$dir"/*.ndjson; do [ -f "$f" ] && gzip -f "$f"; done
    fi
  done
  # Batas ukuran: hapus hari terlama (bukan hari ini) sampai di bawah LOG_MAX_MB.
  while [ "$(du -sk "$OUT" | cut -f1)" -gt $(( MAX_MB * 1024 )) ]; do
    oldest="$(ls -1d "$OUT"/????-??-?? 2>/dev/null | head -n1 || true)"
    [ -n "$oldest" ] && [ "$(basename "$oldest")" != "$today" ] || { echo "PERINGATAN: log hari ini melebihi LOG_MAX_MB=$MAX_MB"; break; }
    rm -rf "$oldest"; echo "batas ukuran: hapus $(basename "$oldest")"
  done
}

# Sapuan manual/uji: `sh /etc/vector/entrypoint.sh sweep` (kompres/hapus sesuai retensi lalu keluar).
if [ "${1:-}" = "sweep" ]; then sweep; exit 0; fi

(
  n=0
  while :; do
    discover || echo "discovery gagal (dilanjutkan)"
    touch "$LINKS/.hb"
    if [ $((n % 120)) -eq 0 ]; then sweep || echo "sweep gagal (dilanjutkan)"; fi
    n=$((n + 1))
    sleep 30
  done
) &

discover || true
echo "logging aktif: proyek=$PROJECT service=[${SERVICES# }] retensi=${RETENTION_DAYS} hari batas=${MAX_MB}MB"
exec vector --config /etc/vector/vector.yaml --threads "${VECTOR_THREADS:-2}"
