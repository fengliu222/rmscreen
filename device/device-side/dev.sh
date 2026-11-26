#!/bin/sh
# Development only: starts the program directly and leaves xochitl alone. xochitl must already be
# stopped, and nothing brings it back when the program ends (`rmscreen-device start --dev`).
cd /home/root/rmscreen || exit 1
APP=rmscreen-screen
if [ "$(systemctl is-active xochitl)" = active ]; then echo "xochitl is running; dev mode needs it stopped" >&2; exit 4; fi
if pidof "$APP" >/dev/null; then echo "already running: $(pidof "$APP")" >&2; exit 5; fi
. ./env.sh
[ -f "$APP.log" ] && [ "$(wc -c < "$APP.log")" -gt 5000000 ] && mv "$APP.log" "$APP.log.old"
echo "=== $(date -u '+%Y-%m-%d %H:%M:%S UTC') $APP via dev.sh" >> "$APP.log"
setsid nohup "./$APP" -platform epaper </dev/null >> "$APP.log" 2>&1 &
