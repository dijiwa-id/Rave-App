#!/usr/bin/env bash
# Uji statis profil `logging` + aturan alert (#37, ADR-0007) memakai image resmi lewat Docker; tanpa menjalankan stack.
#   scripts/logging-check.sh
# 1) vector validate (topologi/VRL), 2) vector test (parse + scrub PII), 3) promtool check config/rules + test rules.
set -euo pipefail
cd "$(dirname "$0")/.."
VECTOR_IMAGE="$(grep -o 'timberio/vector:[^ ]*' docker-compose.prod.yml | head -n1 | tr -d "'\"")"
PROM_IMAGE="prom/prometheus:v3.17.0"
mount() { # path tampilan Docker (WSL: path Windows)
  if command -v wslpath >/dev/null 2>&1; then wslpath -w "$1"; else printf '%s' "$1"; fi
}
LOGGING_DIR="$(mount "$PWD/infra/logging")"
MON_DIR="$(mount "$PWD/infra/monitoring")"
echo "== vector validate ($VECTOR_IMAGE)"
docker run --rm -e LOG_SCRUB_SALT=ujisalt -v "$LOGGING_DIR:/etc/vector:ro" "$VECTOR_IMAGE" validate --no-environment /etc/vector/vector.yaml
echo "== vector test (parse + scrub)"
docker run --rm -e LOG_SCRUB_SALT=ujisalt -v "$LOGGING_DIR:/etc/vector:ro" "$VECTOR_IMAGE" test /etc/vector/vector.yaml /etc/vector/tests/scrub.test.yaml
for c in "check config prometheus.yml" "check rules rules/rave.yml" "test rules tests/rave.test.yml"; do
  echo "== promtool $c"
  # shellcheck disable=SC2086
  docker run --rm -v "$MON_DIR:/w:ro" -w /w --entrypoint promtool "$PROM_IMAGE" $c
done
echo "OK"
