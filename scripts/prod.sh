#!/usr/bin/env bash
# Operasional stack produksi (docker-compose.prod.yml). Lihat docs/DEPLOYMENT.md.
#
#   scripts/prod.sh build              # build semua image bertag RAVE_VERSION (+ GIT_SHA, BUILD_DATE)
#   scripts/prod.sh push               # push image ke RAVE_REGISTRY
#   scripts/prod.sh pull               # tarik image versi RAVE_VERSION dari registry
#   scripts/prod.sh up                 # preflight → up -d → tunggu sehat → smoke test
#   scripts/prod.sh rollback 0.1.0     # jalankan ulang versi lama (image harus sudah ada / bisa di-pull)
#   scripts/prod.sh down | status | logs [service] | smoke
#   scripts/prod.sh backup             # salin dump DB ke off-site sekali (BACKUP_OFFSITE); keluar ≠ 0 bila gagal
#   scripts/prod.sh backup-verify [..] # uji pemulihan dump terbaru ke DB sementara (scripts/backup-verify.sh)
#   sudo scripts/prod.sh monitor-install [--dry-run]   # pasang systemd timer rave-monitor (scripts/install-monitor.sh)
#   sudo scripts/prod.sh monitor-test                  # kirim SATU alert uji (email/webhook) dengan env unit
#        scripts/prod.sh monitor-status                # timer, hasil terakhir, log
#
# Env: ENV_FILE (default .env.production), SMOKE_URL (default dari WEB_BIND), PROFILES="tls kafka" untuk mengaktifkan profil compose.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
# Path relatif terhadap root repo (juga aman untuk Docker Desktop/WSL yang menerjemahkan path).
ENV_FILE="${ENV_FILE:-.env.production}"
export RAVE_ENV_FILE="$ENV_FILE"
# WSL + Docker Desktop: docker.exe hanya menerima env yang terdaftar di WSLENV (tanpa efek di Linux biasa).
export WSLENV="${WSLENV:+$WSLENV:}RAVE_ENV_FILE:RAVE_VERSION:GIT_SHA:BUILD_DATE"
# Override sesaat dari shell (mis. BACKUP_OFFSITE=dir BACKUP_OFFSITE_DIR=/mnt/nas scripts/prod.sh backup).
export WSLENV="$WSLENV:BACKUP_OFFSITE:BACKUP_OFFSITE_DIR:BACKUP_S3_URI:BACKUP_RCLONE_REMOTE:BACKUP_OFFSITE_KEEP_DAYS:BACKUP_MAX_AGE_HOURS"

profile_args=()
for p in ${PROFILES:-}; do profile_args+=(--profile "$p"); done
dc() { docker compose -f docker-compose.prod.yml --env-file "$ENV_FILE" "${profile_args[@]}" "$@"; }
envget() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2-; }

export GIT_SHA="${GIT_SHA:-$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)}"
export BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

web_url() {
  local bind; bind="$(envget WEB_BIND)"; bind="${bind:-80}"
  [[ "$bind" == *:* ]] && echo "http://$bind" || echo "http://127.0.0.1:$bind"
}

# Penjalan JS untuk memeriksa JSON: node host, atau node di container gateway (host VPS cukup Docker, tanpa Node).
js_run() {
  if command -v node >/dev/null 2>&1; then node "$@"
  else docker compose -f docker-compose.prod.yml --env-file "$ENV_FILE" exec -T gateway node "$@"; fi
}

# Satu pemanggilan curl (`--next`) = satu koneksi yang dipakai ulang. Cetak "<label> <kode> <num_connects> <content-type>"
# per request. Pemakaian: curl_seq <label> <out> <url> [<label> <out> <url> ...]
curl_seq() {
  local args=() first=1
  while [ $# -ge 3 ]; do
    [ $first -eq 1 ] || args+=(--next)
    first=0
    args+=(-sS -m 30 -H 'Accept: image/webp,*/*' -o "$2" -w "$1 %{http_code} %{num_connects} %{content_type}\n" "$3")
    shift 3
  done
  curl "${args[@]}"
}

# Fitur v0.5.0 (issue #6): /s/t/<id> lalu /v1 di KONEKSI YANG SAMA (regresi keepalive 2026-11-21, 81f552b: request /v1
# setelah /s/t/ mendapat 400), og.jpg = image/jpeg, varian `?w=` = image/webp, /downloads/manifest.json JSON valid.
smoke_v050() {
  local base="$1" tmp rc=0
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN

  # ID lagu tayang nyata: rilis di beranda publik → lagu pertama rilis itu.
  curl -fsS -m 10 -o "$tmp/home.json" "$base/v1/catalog/home" || { echo "✗ /v1/catalog/home gagal"; return 1; }
  local tid="" rid
  for rid in $(grep -oE '"/app/album/[0-9a-fA-F-]{36}"' "$tmp/home.json" | tr -d '"' | sed 's#/app/album/##' | awk '!s[$0]++' | head -5); do
    curl -fsS -m 10 -o "$tmp/rel.json" "$base/v1/catalog/releases/$rid" 2>/dev/null || continue
    tid="$(grep -oE '"tracks":\[\{"id":"[0-9a-fA-F-]{36}"' "$tmp/rel.json" | head -1 | grep -oE '[0-9a-fA-F-]{36}' || true)"
    [ -n "$tid" ] && break
  done

  if [ -z "$tid" ]; then
    echo "  ! WARN katalog tanpa lagu tayang — cek /s/t, og.jpg & keepalive dilewati"
  else
    local out label code conns ctype
    out="$(curl_seq share "$tmp/share.html" "$base/s/t/$tid" \
                    og "$tmp/og.jpg" "$base/v1/catalog/share/t/$tid/og.jpg" \
                    v1 "$tmp/version.json" "$base/v1/version")" || { echo "✗ urutan /s/t → /v1 gagal (curl)"; return 1; }
    while read -r label code conns ctype; do
      case "$label" in
        share)
          if [ "$code" = 200 ] && [[ "$ctype" == text/html* ]] && grep -q 'property="og:image"' "$tmp/share.html"; then
            echo "  ✓ /s/t/$tid → 200 HTML + og:image"
          else echo "✗ /s/t/$tid → $code ${ctype:--} (harus 200 text/html dengan og:image)"; rc=1; fi ;;
        og|v1)
          local want="image/jpeg" what="og.jpg"
          [ "$label" = v1 ] && { want="application/json"; what="/v1/version"; }
          if [ "$conns" != 0 ]; then
            echo "✗ $what tidak memakai ulang koneksi (num_connects=$conns) — cek keepalive /s/t → /v1 tidak sah"; rc=1
          elif [ "$code" != 200 ] || [[ "$ctype" != "$want"* ]]; then
            echo "✗ $what setelah /s/t di koneksi yang sama → $code ${ctype:--} (harus 200 $want; 400 = regresi keepalive nginx 81f552b)"; rc=1
          else echo "  ✓ $what → 200 $want (koneksi sama, keepalive utuh)"; fi ;;
      esac
    done <<<"$out"
  fi

  # Varian WebP dari sampul upload publik pertama di beranda (berkas demo-art tidak punya varian).
  local media
  media="$(grep -oE '"/v1/catalog/media/[A-Za-z0-9_.-]+\.(jpe?g|png|webp)"' "$tmp/home.json" | head -1 | tr -d '"' || true)"
  if [ -z "$media" ]; then
    echo "  ! WARN tidak ada sampul upload di beranda — cek varian ?w= dilewati"
  else
    local vt
    vt="$(curl -sS -m 30 -H 'Accept: image/webp,*/*' -o /dev/null -w '%{http_code} %{content_type}' "$base$media?w=320")" || vt="curl-gagal"
    if [[ "$vt" == "200 image/webp"* ]]; then echo "  ✓ varian $media?w=320 → image/webp"
    else echo "✗ varian $media?w=320 → $vt (harus 200 image/webp; ffmpeg/cache varian catalog?)"; rc=1; fi
  fi

  # Manifest installer (bind mount ./downloads → /srv/downloads di service web).
  local mc
  mc="$(curl -sS -m 10 -o "$tmp/manifest.json" -w '%{http_code}' "$base/downloads/manifest.json")" || mc="curl-gagal"
  if [ "$mc" != 200 ]; then
    echo "✗ /downloads/manifest.json → $mc (bind mount ./downloads:/srv/downloads di service web?)"; rc=1
  elif js_run -e 'JSON.parse(process.argv[1])' "$(cat "$tmp/manifest.json")" 2>/dev/null; then
    echo "  ✓ /downloads/manifest.json → JSON valid"
  else echo "✗ /downloads/manifest.json bukan JSON valid"; rc=1; fi

  # SEO (issue #27): robots.txt & sitemap.xml asli (bukan HTML SPA), rute tak dikenal = 404 sungguhan, rute valid tetap 200.
  local rb sm nf ok
  rb="$(curl -sS -m 10 -w '\n%{http_code} %{content_type}' "$base/robots.txt")" || rb="curl-gagal"
  if [[ "$rb" == *"Sitemap:"* && "$rb" == *"200 text/plain"* ]]; then echo "  ✓ /robots.txt → text/plain + Sitemap"
  else echo "✗ /robots.txt bukan robots.txt asli (nginx default.conf.template?)"; rc=1; fi
  sm="$(curl -sS -m 10 -w '\n%{http_code}' "$base/sitemap.xml")" || sm="curl-gagal"
  if [[ "$sm" == "<?xml"* && "$sm" == *"<urlset"* && "$sm" == *$'\n200' ]]; then echo "  ✓ /sitemap.xml → XML urlset"
  else echo "✗ /sitemap.xml bukan sitemap asli"; rc=1; fi
  nf="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$base/rute-yang-tidak-ada-$RANDOM")" || nf="curl-gagal"
  ok="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$base/premium")" || ok="curl-gagal"
  if [ "$nf" = 404 ] && [ "$ok" = 200 ]; then echo "  ✓ rute tak dikenal → 404, /premium → 200"
  else echo "✗ 404 sungguhan gagal: rute tak dikenal=$nf (harus 404), /premium=$ok (harus 200)"; rc=1; fi
  return $rc
}

smoke() {
  local base="${SMOKE_URL:-$(web_url)}"; base="${base%/}"
  echo "→ smoke test $base"
  local v; v="$(curl -fsS -m 5 "$base/v1/version")" || { echo "✗ /v1/version gagal"; return 1; }
  echo "  versi API: $v"
  local s; s="$(curl -fsS -m 10 "$base/v1/status")" || { echo "✗ /v1/status gagal"; return 1; }
  js_run -e '
    const s = JSON.parse(process.argv[1]);
    for (const x of s.services) console.log(`  ${x.ok ? "✓" : "✗"} ${x.service.padEnd(13)} ${x.version ?? "-"} ${x.ms}ms`);
    if (s.version_drift?.length) console.log("  ! versi tidak seragam:", s.version_drift.join(", "));
    process.exit(s.ok && !s.version_drift?.length ? 0 : 1);
  ' "$s" || { echo "✗ ada service tidak sehat / versi tidak seragam"; return 1; }
  curl -fsS -m 5 -o /dev/null "$base/" || { echo "✗ web / tidak merespons"; return 1; }
  smoke_v050 "$base" || { echo "✗ smoke fitur v0.5.0 gagal"; return 1; }
  echo "✓ smoke test lolos"
}

wait_healthy() {
  echo "→ menunggu semua container sehat (maks 180 dtk)"
  local deadline=$((SECONDS + 180))
  while :; do
    local bad; bad="$(dc ps --format '{{.Service}}|{{.Health}}|{{.State}}' | awk -F'|' '($2!="" && $2!="healthy") || $3!="running" {print $1}')"
    [ -z "$bad" ] && { echo "✓ semua container sehat"; return 0; }
    [ $SECONDS -ge $deadline ] && { echo "✗ belum sehat: $bad"; dc ps; return 1; }
    sleep 3
  done
}

cmd="${1:-status}"; shift || true
case "$cmd" in
  build) echo "→ build RAVE v$(envget RAVE_VERSION) ($GIT_SHA)"; dc build "$@" ;;
  push) dc push "$@" ;;
  pull) dc pull "$@" ;;
  up)
    # env_file `required: false` (monitor.env) butuh Compose >= 2.24; versi lama gagal mem-parse SELURUH compose.
    cv="$(docker compose version --short 2>/dev/null | sed 's/^v//')"
    [ "$(printf '2.24\n%s\n' "${cv:-0}" | sort -V | head -1)" = "2.24" ] || { echo "✗ Docker Compose $cv < 2.24 — upgrade plugin compose dulu (docs/DEPLOYMENT.md)"; exit 1; }
    bash scripts/prod-preflight.sh "$ENV_FILE"
    dc up -d --remove-orphans "$@"
    wait_healthy
    smoke
    ;;
  rollback)
    [ -n "${1:-}" ] || { echo "usage: $0 rollback <versi>"; exit 1; }
    export RAVE_VERSION="$1"
    echo "→ rollback ke v$RAVE_VERSION (migrasi DB tidak di-rollback — lihat docs/DEPLOYMENT.md §Rollback)"
    dc up -d --remove-orphans
    wait_healthy
    smoke
    ;;
  down) dc down "$@" ;;
  status) dc ps ;;
  logs) dc logs -f --tail=200 "$@" ;;
  smoke) smoke ;;
  backup) dc run --rm --no-deps -T backup-offsite once ;;
  backup-verify) ENV_FILE="$ENV_FILE" bash scripts/backup-verify.sh --compose "$@" ;;
  monitor-install) bash scripts/install-monitor.sh install --env-file "$ENV_FILE" "$@" ;;
  monitor-uninstall) bash scripts/install-monitor.sh uninstall "$@" ;;
  monitor-test) bash scripts/install-monitor.sh test ;;
  monitor-run) bash scripts/install-monitor.sh run ;;
  monitor-status) bash scripts/install-monitor.sh status ;;
  *) echo "perintah tidak dikenal: $cmd"; exit 1 ;;
esac
