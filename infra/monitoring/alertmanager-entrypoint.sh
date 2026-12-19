#!/bin/sh
# Menyusun /tmp/alertmanager.yml dari env kanal alert yang SAMA dengan monitor:prod (infra/systemd/monitor.env.example):
# ALERT_EMAIL_TO/FROM + ALERT_SMTP_URL (atau ALERT_SMTP_HOST/PORT/USER/PASS, atau RESEND_API_KEY) dan ALERT_WEBHOOK_URL
# (+ ALERT_TELEGRAM_CHAT_ID). Rahasia ditulis ke berkas tmpfs 0600 (opsi *_file Alertmanager), bukan ke YAML/argv.
set -eu
umask 077
D=/tmp/am; C=/tmp/alertmanager.yml; mkdir -p "$D"
q() { printf "'%s'" "$(printf %s "$1" | sed "s/'/''/g")"; }   # string YAML aman
dec() { # URL-decode HANYA %XX (sisanya apa adanya, termasuk \ dan %zz)
  s=$1; o=""
  while [ -n "$s" ]; do
    case $s in
      %[0-9A-Fa-f][0-9A-Fa-f]*) h=${s#%}; h=${h%"${h#??}"}; o="$o$(printf "\\x$h")"; s=${s#???} ;;
      *) c=${s%"${s#?}"}; o="$o$c"; s=${s#?} ;;
    esac
  done
  printf '%s' "$o"
}
v() { eval "printf %s \"\${$1:-}\""; }

TO=$(v ALERT_EMAIL_TO); HOST=""; PORT=""; USER=""; PASS=""
if [ -n "${ALERT_SMTP_URL:-}" ]; then
  u=$ALERT_SMTP_URL; scheme=${u%%://*}; r=${u#*://}
  case $r in *@*) cred=${r%@*}; hp=${r##*@}; USER=$(dec "${cred%%:*}"); PASS=$(dec "${cred#*:}") ;; *) hp=$r ;; esac
  hp=${hp%%/*}; HOST=${hp%%:*}
  case $hp in *:*) PORT=${hp##*:} ;; *) if [ "$scheme" = smtps ]; then PORT=465; else PORT=587; fi ;; esac
elif [ -n "${ALERT_SMTP_HOST:-}" ]; then
  HOST=$ALERT_SMTP_HOST; PORT=${ALERT_SMTP_PORT:-465}; USER=$(v ALERT_SMTP_USER); PASS=$(v ALERT_SMTP_PASS)
elif [ "${ALERT_EMAIL_PROVIDER:-auto}" != smtp ] && [ -n "${ALERT_RESEND_API_KEY:-${RESEND_API_KEY:-}}" ]; then
  HOST=smtp.resend.com; PORT=465; USER=resend; PASS=${ALERT_RESEND_API_KEY:-$RESEND_API_KEY}
fi
FROM=$(v ALERT_EMAIL_FROM); if [ -z "$FROM" ]; then case $USER in *@*) FROM=$USER ;; esac; fi

EMAIL=""
if [ -n "$TO" ] && [ -n "$HOST" ] && [ -n "$FROM" ]; then EMAIL=1; printf '%s' "$PASS" > "$D/smtp_pass"
elif [ -n "$TO" ]; then echo "PERINGATAN: ALERT_EMAIL_TO diisi tetapi SMTP/Resend/FROM belum lengkap - email dilewati." >&2; fi

# Telegram/Discord/Slack memakai integrasi bawaan; URL lain = webhook JSON Alertmanager.
WH=$(v ALERT_WEBHOOK_URL); HOOK=""
if [ -n "$WH" ]; then
  case $WH in
    https://api.telegram.org/bot*) HOOK=telegram; t=${WH#https://api.telegram.org/bot}; printf '%s' "${t%%/*}" > "$D/hook" ;;
    https://discord.com/api/webhooks/*|https://discordapp.com/api/webhooks/*) HOOK=discord; printf '%s' "$WH" > "$D/hook" ;;
    https://hooks.slack.com/*) HOOK=slack; printf '%s' "$WH" > "$D/hook" ;;
    *) HOOK=webhook; printf '%s' "$WH" > "$D/hook" ;;
  esac
  if [ "$HOOK" = telegram ]; then
    CHAT=$(v ALERT_TELEGRAM_CHAT_ID); c=${CHAT#-}
    case $c in ''|*[!0-9]*) echo "PERINGATAN: ALERT_TELEGRAM_CHAT_ID kosong/bukan angka - Telegram dilewati." >&2; HOOK="" ;; esac
  fi
fi

HEAD='[RAVE {{ .Status | toUpper }}] prod {{ .GroupLabels.severity }}\n'
BODY='{{ range .Alerts }}[{{ .Status }}] {{ .Labels.alertname }} - {{ .Annotations.summary }}{{ if .Annotations.description }}\n  {{ .Annotations.description }}{{ end }}\n  Runbook: docs/{{ .Annotations.runbook }}\n{{ end }}'
SUBJ='{{ if eq .Status "firing" }}[RAVE ALERT]{{ else }}[RAVE PULIH]{{ end }} prod {{ .GroupLabels.severity }}: {{ range .Alerts }}{{ .Labels.alertname }} {{ end }}'

{
  if [ -n "$EMAIL" ]; then
    printf 'global: { resolve_timeout: 5m, smtp_from: %s, smtp_smarthost: %s, smtp_auth_username: %s, smtp_auth_password_file: %s }\n' \
      "$(q "$FROM")" "$(q "$HOST:$PORT")" "$(q "$USER")" "$D/smtp_pass"
  else echo 'global: { resolve_timeout: 5m }'; fi
  cat <<'Y'
route:
  receiver: rave
  group_by: [severity]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - { matchers: ['severity="warn"'], receiver: rave, repeat_interval: 12h }
receivers:
  - name: rave
Y
  [ -z "$EMAIL" ] || printf '    email_configs:\n      - { to: %s, send_resolved: true, html: "", text: "%s", headers: { Subject: %s } }\n' "$(q "$TO")" "$BODY" "$(q "$SUBJ")"
  case $HOOK in
    telegram) printf '    telegram_configs:\n      - { bot_token_file: %s, chat_id: %s, parse_mode: "", send_resolved: true, message: "%s%s" }\n' "$D/hook" "$(v ALERT_TELEGRAM_CHAT_ID)" "$HEAD" "$BODY" ;;
    discord) printf '    discord_configs:\n      - { webhook_url_file: %s, send_resolved: true, message: "%s%s" }\n' "$D/hook" "$HEAD" "$BODY" ;;
    slack) printf '    slack_configs:\n      - { api_url_file: %s, send_resolved: true, text: "%s%s" }\n' "$D/hook" "$HEAD" "$BODY" ;;
    webhook) printf '    webhook_configs:\n      - { url_file: %s, send_resolved: true }\n' "$D/hook" ;;
  esac
} > "$C"

[ -n "$EMAIL$HOOK" ] || echo "PERINGATAN: tidak ada kanal alert terisi (ALERT_EMAIL_*/ALERT_WEBHOOK_URL) - alert hanya terlihat di UI Alertmanager." >&2
echo "alertmanager: kanal aktif -> email=${EMAIL:-0} webhook=${HOOK:-none}" >&2
# Rahasia sudah ada di berkas tmpfs; jangan diwariskan ke environ proses (docker inspect tetap memuat nilai dari compose).
unset ALERT_SMTP_PASS ALERT_SMTP_URL ALERT_WEBHOOK_URL RESEND_API_KEY ALERT_RESEND_API_KEY
exec /bin/alertmanager --config.file="$C" "$@"
