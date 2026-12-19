#!/bin/sh
# Tulis METRICS_TOKEN ke tmpfs (dibaca scrape lewat `files:`), lalu jalankan Prometheus. Token tidak pernah ada di repo/image/argv.
set -eu
umask 077
if [ -z "${METRICS_TOKEN:-}" ]; then echo "PERINGATAN: METRICS_TOKEN kosong - scrape /metrics produksi akan 404/401 (target down)." >&2; fi
printf '%s' "${METRICS_TOKEN:-}" > /tmp/metrics_token
unset METRICS_TOKEN # tidak diwariskan ke environ proses (docker inspect tetap memuat nilai dari compose)
exec /bin/prometheus "$@"
