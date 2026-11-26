#!/bin/bash
# usage: e2e/odd-pages.sh
# Pushes pages that are empty, broken, carry a <script>, link an image on the web, or run far past
# 8 screens. Passes when the tablet answers every one (displayed, or page_error) and is still online
# afterwards; the long one must come back as 8 screens, truncated.
set -euo pipefail
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
long=$(for i in $(seq 1 600); do printf '<p>第 %d 段：墨水屏上的长页面会被截在 8 屏。</p>' "$i"; done)
failed=0
push() {
  local name=$1 html=$2 expect=$3 answer
  answer=$(jq -n --arg html "$html" --arg id "$(uuidgen | tr 'A-Z' 'a-z')" '{id: $id, html: $html}' |
    curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page")
  got=$(jq -r 'if .displayed then "displayed \(.screens) \(.truncated)" elif .error then "page_error" else "no answer" end' <<< "$answer")
  if [[ "$got" == $expect ]]; then echo "PASS $name: $got"; else echo "FAIL $name: expected $expect, got $got ($answer)"; failed=1; fi
}
push empty '' 'displayed 1 false'
push broken '<div><p>没有闭合的标签<table><tr><td>格子' 'displayed 1 false'
push script '<p>前面</p><script>while(true){}</script><p>后面</p>' 'displayed 1 false'
push remote-image '<p>外链图片：</p><img src="https://example.com/a.png" width="300" height="200"><p>图片之后</p>' 'displayed 1 false'
push long "$long" 'displayed 8 true'
[ "$(curl -sS -m 5 "$server/v1/screens/$screen" | jq -r .device)" = online ] || { echo "FAIL the tablet is no longer online"; failed=1; }
[ $failed = 0 ] && echo "PASS odd pages" || exit 1
