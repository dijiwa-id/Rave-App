#!/bin/sh
# Cari log terpusat di dalam container vector:
#   docker compose exec vector sh /logq.sh [-s service] [-l level] [-d hari] [-n maks] [pola ...]
#   contoh: ... sh /logq.sh -s finance -l error          (error finance, 1 hari)
#           ... sh /logq.sh 55e2d61c-5221-4e01-8ab6      (satu request_id, lintas service)
# Keluaran = NDJSON (satu event per baris); pipe ke `jq` di mesin sendiri. Baris sudah tersamar (scrub.vrl).
set -eu
DIR=/var/log/rave; SVC='*'; LEVEL=''; DAYS=1; MAX=200
while getopts 's:l:d:n:' o; do
  case "$o" in s) SVC="$OPTARG" ;; l) LEVEL="$OPTARG" ;; d) DAYS="$OPTARG" ;; n) MAX="$OPTARG" ;; *) exit 2 ;; esac
done
shift $((OPTIND - 1))
case "$SVC" in *[!a-z0-9*-]*) echo "service tidak valid" >&2; exit 2 ;; esac
for v in "$DAYS" "$MAX"; do case "$v" in ''|*[!0-9]*) echo "angka tidak valid" >&2; exit 2 ;; esac; done
i=0
while [ "$i" -lt "$DAYS" ]; do
  day="$(date -u -d "@$(( $(date -u +%s) - i * 86400 ))" +%F)"
  for f in "$DIR/$day"/$SVC.ndjson "$DIR/$day"/$SVC.ndjson.gz; do
    [ -f "$f" ] || continue
    case "$f" in *.gz) zcat "$f" ;; *) cat "$f" ;; esac
  done
  i=$((i + 1))
done | {
  if [ -n "$LEVEL" ]; then grep -F "\"level\":\"$LEVEL\""; else cat; fi
} | {
  p="$(printf '%s' "${1:-}")"
  if [ -n "$p" ]; then grep -F -- "$p"; else cat; fi
} | tail -n "$MAX"
