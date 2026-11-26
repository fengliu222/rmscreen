#!/bin/bash
# usage: e2e/reconnect.sh
# The tablet must be connected to a local `wrangler dev` started from this repository's server/ on
# the port in config.json, and the program started with the debug input (RMSCREEN_DEBUG_PORT,
# default 7777).
# Pushes a page with a button, stops that Server, taps the button while it is down, starts the
# Server again with the same storage (RMSCREEN_PERSIST_DIR) and checks: the tablet is back within
# 30 s; the tap reached the Server afterwards, for that page; the Server did not send the page
# again (the tablet's hello named it). The restarted Server keeps running; its output goes to
# $RMSCREEN_PERSIST_DIR.log.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
persist=${RMSCREEN_PERSIST_DIR:?set RMSCREEN_PERSIST_DIR to the --persist-to directory of the running wrangler dev}
port=${server##*:}
info() { curl -sS -m 3 "$server/v1/screens/$screen" 2>/dev/null || true; }
fail() { echo "FAIL reconnect: $*"; exit 1; }

[ "$(info | jq -r .device)" = online ] || fail "the tablet is not online to begin with"
page=$(uuidgen | tr 'A-Z' 'a-z')
jq -n --arg id "$page" '{id: $id, html: "<div data-action=\"offline-tap\" style=\"margin: 300px 60px; height: 200px; border: 4px solid #000; font-size: 48px\">断线时点这里</div>"}' |
  curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page" | jq -e .displayed >/dev/null || fail "the test page was not shown"
seq=$(info | jq .last_seq)
echo "page on screen $page, last_seq $seq; stopping the Server on port $port"
pkill -f "wrangler.* dev .*--port $port" || true
lsof -ti "tcp:$port" -sTCP:LISTEN | xargs kill 2>/dev/null || true
for _ in $(seq 20); do [ -z "$(info)" ] && break; sleep 0.5; done
[ -z "$(info)" ] || fail "the Server is still answering"
sleep 3
"$here/bin/rmscreen-device" ssh "echo '{\"type\":\"tap\",\"x\":360,\"y\":400}' | timeout 5 nc 127.0.0.1 ${RMSCREEN_DEBUG_PORT:-7777}" >/dev/null
echo "tapped the button while the Server was down; starting it again"
# Every descriptor redirected, so the Server does not hold the caller's pipe open.
nohup bun run --cwd "$here/../server" dev --ip 0.0.0.0 --port "$port" --persist-to "$persist" </dev/null >"$persist.log" 2>&1 &
for _ in $(seq 60); do [ -n "$(info)" ] && break; sleep 0.5; done
started=$(date +%s)
until [ "$(info | jq -r .device 2>/dev/null)" = online ]; do
  [ $(( $(date +%s) - started )) -gt 30 ] && fail "the tablet did not reconnect within 30 s"
  sleep 1
done
echo "tablet back after $(( $(date +%s) - started )) s"
events=$(curl -sS -m 10 "$server/v1/screens/$screen/events?after=$seq&wait=5")
jq -c '.events[]' <<< "$events"
[ "$(jq -r '.events[0] | "\(.kind) \(.page_id)"' <<< "$events")" = "action $page" ] || fail "expected the tap as an action for page $page"
log=$("$here/bin/rmscreen-device" ssh "tail -n 200 /home/root/rmscreen/rmscreen-screen.log" | sed -n '/connected to/h; /connected to/!H; ${x;p;}')
grep -q "\"page_id\":\"$page\"" <<< "$log" || fail "the last hello did not name page $page"
! grep -q "shown $page" <<< "$log" || fail "the page was shown again after reconnecting"
echo "PASS reconnect: back within 30 s, the tap arrived for page $page, the page was not sent again"
