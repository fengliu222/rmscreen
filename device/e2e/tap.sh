#!/bin/bash
# usage: e2e/tap.sh <x> <y> [expected kind: action | change | none]
# Taps the tablet at window x,y through the program's debug input (the program must have been
# started with RMSCREEN_DEBUG_PORT, default 7777 here), then prints the events that reached the
# Server within 5 seconds. Passes when the first new event has the expected kind, or, for "none",
# when no event came.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
x=$1 y=$2 kind=${3:-}
port=${RMSCREEN_DEBUG_PORT:-7777}
before=$(curl -sS -m 5 "$server/v1/screens/$screen" | jq .last_seq)
"$here/bin/rmscreen-device" ssh "echo '{\"type\":\"tap\",\"x\":$x,\"y\":$y}' | timeout 5 nc 127.0.0.1 $port" >/dev/null
events=$(curl -sS -m 10 "$server/v1/screens/$screen/events?after=$before&wait=$([ "$kind" = none ] && echo 2 || echo 5)")
jq -c '.events[]' <<< "$events"
[ -z "$kind" ] && exit 0
got=$(jq -r '.events[0].kind // "none"' <<< "$events")
if [ "$got" = "$kind" ]; then echo "PASS tap $x,$y: $kind"; else echo "FAIL tap $x,$y: expected $kind, got $got"; exit 1; fi
