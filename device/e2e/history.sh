#!/bin/bash
# usage: e2e/history.sh [directory for the screenshots]
# The history of the last 10 pages, the standby page and the status bar, end to end:
#   1. empty history -> the standby page (screenshot standby.png)
#   2. 12 numbered pages pushed -> pages 3..12 kept, page 12 current, 10 pairs of files on the tablet
#   3. swipe down 3 times, up once -> page 10, status bar "第 8/10 份" (screenshot browsed.png)
#   4. tap the toggle and the button on page 10 -> the action carries page 10's id and the toggle
#   5. restart the program -> still page 10, toggle still on (screenshot restarted.png)
#   6. a page with a radio group, a checkbox and a data-toggle group (data-value): choose, push
#      another page, swipe back, press its button -> the action reports the choices made before
#      leaving (they were put back)
# The tablet's Server must be a local `wrangler dev` (or any Server) from config.json. The script
# points the tablet at a fresh screen name so that the Server has no page for it, restarts the
# program with --dev and the debug input (RMSCREEN_DEBUG_PORT, default 7777; xochitl must be
# stopped), and puts the tablet's config.json back at the end. Screenshots are for checking by eye:
# the script prints what each one should show.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
dev="$here/bin/rmscreen-device"
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
shots=${1:-${TMPDIR:-/tmp}/rmscreen-history}
mkdir -p "$shots"
export RMSCREEN_DEBUG_PORT=${RMSCREEN_DEBUG_PORT:-7777}
screen=e2e-history-$(date +%s)-$RANDOM
failed=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: expected '$3', got '$2'"; failed=1; fi; }
info() { curl -sS -m 3 "$server/v1/screens/$screen" 2>/dev/null || true; }
wait_online() { for _ in $(seq 40); do [ "$(info | jq -r .device 2>/dev/null)" = online ] && return; sleep 0.5; done; echo "FAIL the tablet did not come online"; exit 1; }
restart() { "$dev" stop >/dev/null; "$dev" start --dev >/dev/null; wait_online; sleep 2; }
on_tablet() { "$dev" ssh "$@"; }
debug() { on_tablet "echo '$1' | timeout 5 nc 127.0.0.1 $RMSCREEN_DEBUG_PORT" >/dev/null; sleep 1.2; }
shot() { curl -sS -m 10 -o "$shots/$1" "$server/v1/screens/$screen/screenshot"; echo "screenshot $shots/$1: $2"; }
index() { on_tablet "cat /home/root/rmscreen/history/index.json" | jq -r "$1"; }

original=$(on_tablet "cat /home/root/rmscreen/config.json")
put_back() {
  echo "$original" | "$dev" ssh "cat > /home/root/rmscreen/config.json"
  "$dev" stop >/dev/null
  "$dev" start --dev >/dev/null
  screen=$(jq -r .screen <<< "$original")
  wait_online
  echo "tablet config put back and online again: $original"
}
trap put_back EXIT
"$dev" stop >/dev/null
jq -n --arg server "$(jq -r .server <<< "$original")" --arg screen "$screen" '{server: $server, screen: $screen}' | on_tablet "rm -rf /home/root/rmscreen/history; cat > /home/root/rmscreen/config.json"
"$dev" start --dev >/dev/null
wait_online
sleep 2
check "empty history: no page on the Server" "$(info | jq -r .page_id)" null
shot standby.png "the standby page, 已连接，等待页面 and the time"

ids=()
for n in $(seq 1 12); do
  id=$(uuidgen | tr 'A-Z' 'a-z')
  ids+=("$id")
  html="<!doctype html><html><head><meta charset=utf-8><style>
body { margin: 0; font-family: sans-serif; }
h1 { position: absolute; left: 60px; top: 60px; margin: 0; font-size: 72px; }
.box { position: absolute; left: 60px; width: 600px; height: 150px; border: 4px solid #000; font-size: 48px; display: flex; align-items: center; justify-content: center; }
</style></head><body><h1>第 $n 份</h1>
<div class=box style='top: 300px' data-toggle data-name=mark>标记</div>
<div class=box style='top: 600px' id=pick data-action=pick-$n>选这份</div></body></html>"
  answer=$(jq -n --arg id "$id" --arg html "$html" --arg title "第 $n 份" '{id: $id, html: $html, title: $title}' |
    curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page")
  [ "$(jq -r .displayed <<< "$answer")" = true ] || { echo "FAIL push $n: $answer"; failed=1; }
done
check "12 pushed: history keeps pages 3..12" "$(index '.order | join(" ")')" "${ids[*]:2:10}"
check "12 pushed: page 12 is current" "$(index .current)" "${ids[11]}"
check "12 pushed: 10 pages on the tablet" "$(on_tablet 'ls /home/root/rmscreen/history/*.html | wc -l; ls /home/root/rmscreen/history/*.json | wc -l' | tr -d ' ' | tr '\n' ' ')" "10 11 "

for dy in 400 400 400 -400; do debug "{\"type\":\"swipe\",\"dx\":0,\"dy\":$dy}"; done
check "down 3, up 1: page 10 is current" "$(index .current)" "${ids[9]}"
shot browsed.png "第 10 份, status bar 第 8/10 份"

seq=$(info | jq .last_seq)
debug '{"type":"tap","x":360,"y":375}'
debug '{"type":"tap","x":360,"y":675}'
events=$(curl -sS -m 10 "$server/v1/screens/$screen/events?after=$seq&wait=3")
check "tap on page 10: change, then action pick-10, both for page 10" \
  "$(jq -r '[.events[] | "\(.kind) \(.action) \(.page_id)"] | join(", ")' <<< "$events")" \
  "change null ${ids[9]}, action pick-10 ${ids[9]}"
check "tap on page 10: the action carries the toggle" "$(jq -c '.events[-1].values' <<< "$events")" '{"mark":true}'

restart
check "after restart: page 10 is current" "$(index .current)" "${ids[9]}"
check "after restart: hello named page 10" "$(on_tablet 'grep "\"type\":\"hello\"" /home/root/rmscreen/rmscreen-screen.log | tail -n 1' | grep -o "${ids[9]}" || true)" "${ids[9]}"
check "after restart: 10 pages on the tablet" "$(on_tablet 'ls /home/root/rmscreen/history/*.html | wc -l' | tr -d ' ')" 10
shot restarted.png "第 10 份 with 标记 black (on), status bar 第 8/10 份"

form=$(uuidgen | tr 'A-Z' 'a-z')
html="<!doctype html><html><head><meta charset=utf-8><style>
body { margin: 0; font-family: sans-serif; }
.box { position: absolute; left: 60px; width: 600px; height: 150px; border: 4px solid #000; font-size: 48px; display: flex; align-items: center; justify-content: center; }
</style></head><body>
<label class=box style='top: 300px'><input type=radio name=size value=s> 小</label>
<label class=box style='top: 500px'><input type=radio name=size value=m> 中</label>
<label class=box style='top: 700px'><input type=checkbox name=urgent> 急</label>
<div class=box style='top: 900px' data-action=send>发送</div>
<div class=box style='top: 1100px' data-toggle data-name=color data-value=red>红</div>
<div class=box style='top: 1300px' data-toggle data-name=color data-value=blue>蓝</div></body></html>"
jq -n --arg id "$form" --arg html "$html" '{id: $id, html: $html}' | curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page" >/dev/null
debug '{"type":"tap","x":360,"y":575}'
debug '{"type":"tap","x":360,"y":775}'
debug '{"type":"tap","x":360,"y":1375}'
jq -n --arg id "$(uuidgen | tr 'A-Z' 'a-z')" '{id: $id, html: "<h1>又一页</h1>"}' | curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page" >/dev/null
debug '{"type":"swipe","dx":0,"dy":400}'
seq=$(info | jq .last_seq)
debug '{"type":"tap","x":360,"y":975}'
events=$(curl -sS -m 10 "$server/v1/screens/$screen/events?after=$seq&wait=3")
check "back on the form page: radio, checkbox and data-toggle group put back" "$(jq -cS '.events[0] | [.page_id == "'"$form"'", .action, .values]' <<< "$events")" '[true,"send",{"color":"blue","size":"m","urgent":true}]'
shot form.png "中 and 急 checked, 蓝 black"

[ $failed = 0 ] && echo "PASS history" || { echo "FAIL history"; exit 1; }
