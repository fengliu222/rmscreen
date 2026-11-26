#!/bin/bash
# usage: e2e/system.sh [screenshot.png]
# System actions (protocol/README.md, 系统动作): pushes a page with a link, a data-run element, a
# link that also has data-action, and a data-run element whose name is not allowed; taps each
# through the debug input (RMSCREEN_DEBUG_PORT, default 7777). Passes when the Server received
#   system {"type":"open","href":...} for the link, system {"type":"run","name":...} for data-run,
#   a plain action (system null) for the element with data-action, and nothing for the bad name.
# The screenshot is taken right after tapping the data-run element: it should look pressed.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
shot=${1:-${TMPDIR:-/tmp}/rmscreen-system.png}
tap() { "$here/bin/rmscreen-device" ssh "echo '{\"type\":\"tap\",\"x\":360,\"y\":$1}' | timeout 5 nc 127.0.0.1 ${RMSCREEN_DEBUG_PORT:-7777}" >/dev/null; }
id=$(uuidgen | tr 'A-Z' 'a-z')
html="<!doctype html><html><head><meta charset=utf-8><style>
body { margin: 0; font-family: sans-serif; }
.box { position: absolute; left: 60px; width: 600px; height: 150px; border: 4px solid #000; font-size: 48px; display: flex; align-items: center; justify-content: center; color: #000; }
</style></head><body>
<a class=box style='top: 300px' id=link-quote href='https://example.com/quotes/2026?vendor=a&amp;q=1'>报价单</a>
<div class=box style='top: 500px' id=btn-build data-run=open-report>生成报告</div>
<a class=box style='top: 700px' id=both href='https://example.com/x' data-action=approve>批准</a>
<div class=box style='top: 900px' id=bad data-run='Bad Name'>名字不合规</div></body></html>"
jq -n --arg id "$id" --arg html "$html" '{id: $id, html: $html}' |
  curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page" | jq -e .displayed >/dev/null
seq=$(curl -sS -m 5 "$server/v1/screens/$screen" | jq .last_seq)
tap 375; sleep 1.5
tap 575; sleep 0.3
curl -sS -m 10 -o "$shot" "$server/v1/screens/$screen/screenshot" && echo "screenshot $shot: 生成报告 pressed (black)"
sleep 1.5
tap 775; sleep 1.5
tap 975; sleep 1.5
events=$(curl -sS -m 10 "$server/v1/screens/$screen/events?after=$seq")
jq -c '.events[] | {page_id, kind, action, element, system}' <<< "$events"
got=$(jq -cS '[.events[] | select(.page_id == "'"$id"'") | [.kind, .action, .element, .system]]' <<< "$events")
expected='[["system",null,"link-quote",{"type":"open","href":"https://example.com/quotes/2026?vendor=a&q=1"}],["system",null,"btn-build",{"type":"run","name":"open-report"}],["action","approve","both",null]]'
if [ "$got" = "$(jq -cS . <<< "$expected")" ]; then echo "PASS system actions"; else echo "FAIL system actions: expected $expected"; exit 1; fi
