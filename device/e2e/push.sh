#!/bin/bash
# usage: e2e/push.sh <page.html> <expected screens> [screenshot.png]
# Pushes the page to the Server (from RMSCREEN_CONFIG_DIR, default ~/.config/rmscreen/config.json),
# prints the Server's answer, saves a screenshot, and passes when the tablet was online, showed
# the page and split it into the expected number of screens. Prints the page id last.
set -euo pipefail
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
page=$1 expected=$2 shot=${3:-${TMPDIR:-/tmp}/rmscreen-push.png}
id=$(uuidgen | tr 'A-Z' 'a-z')
answer=$(jq -n --rawfile html "$page" --arg id "$id" --arg title "$(basename "$page" .html)" '{id: $id, html: $html, title: $title}' |
  curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page")
echo "$answer"
curl -sS -m 10 -o "$shot" "$server/v1/screens/$screen/screenshot" && echo "screenshot: $shot"
if [ "$(jq -r '"\(.device) \(.displayed) \(.screens)"' <<< "$answer")" = "online true $expected" ]; then
  echo "PASS push $(basename "$page"): online, displayed, $expected screens"
else
  echo "FAIL push $(basename "$page"): expected online, displayed, $expected screens"
  exit 1
fi
echo "page_id $id"
