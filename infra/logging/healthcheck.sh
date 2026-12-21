#!/bin/sh
# Sehat = API Vector menjawab dan loop discovery/retensi masih berdenyut (<= 3 menit).
wget -qO- http://127.0.0.1:8686/health >/dev/null 2>&1 || exit 1
[ -n "$(find /tmp/rave-logs/.hb -mmin -3 2>/dev/null)" ] || exit 1
