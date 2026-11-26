#!/bin/bash
# 整条链路的测试：真的 ~/.local/bin/rmscreen、云端的 Server、真设备。说明见 e2e/README.md。
#
#   e2e/run.sh              跑全部场景（设备程序要带调试入口运行）
#   e2e/run.sh 1 2 5 7      只跑这几个场景（这四个不需要调试入口）
#
# 每个场景打印 PASS 或 FAIL，最后汇总；有 FAIL 时退出码 1，前提不满足时退出码 2。
# 输出里的屏名只留前 4 位。
set -uo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
RM=$HOME/.local/bin/rmscreen
DEV=$repo/device/bin/rmscreen-device
CONF=$HOME/.config/rmscreen/config.json
STATE=$HOME/.local/state/rmscreen
HIST=$HOME/.local/share/rmscreen/history
PORT=${RMSCREEN_DEBUG_PORT:-7777}
# 本次运行的标记：写进页面标题、按钮名、链接和临时文件名，区分这一次和以前推过的东西
NONCE=$(date +%H%M%S)-$RANDOM
tmp=$(mktemp -d)

scenarios=${*:-1 2 3 4 5 6 7 8 9 10}
wants() { [[ " $scenarios " == *" $1 "* ]]; }
needs_tap=false needs_window=false
for n in 3 4 6 8 9 10; do wants $n && needs_tap=true && needs_window=true; done

die() { echo "前提不满足：$*" >&2; exit 2; }
python3 -I -c 'import PIL' 2>/dev/null || die "要有带 Pillow 的 python3（比较截图用）"
[ -x "$RM" ] || die "没有 ${RM}，先运行 cli/install.sh"
[ -f "$CONF" ] || die "没有 ${CONF}，先运行 rmscreen setup <Server 地址>"
server=$(jq -r '.server // empty' "$CONF")
screen=$(jq -r '.screen // empty' "$CONF")
[ -n "$server" ] && [ -n "$screen" ] || die "$CONF 里缺 server 或 screen"
# 只测云端：本机或局域网的 Server 不算
[[ $server == https://* ]] && [[ $server != *localhost* ]] && [[ $server != *127.0.0.1* ]] || die "Server 地址 $server 不是云端的 https 地址"
mask() { sed "s/$screen/${screen:0:4}…/g"; }
api() { curl -sS -m 15 "$server/v1/screens/$screen$1"; }
# 设备上的程序在不在监听调试入口的端口（设备的 busybox nc 没有 -z，看 /proc/net/tcp 里状态 0A 即 LISTEN 的端口）
debug_open() { "$DEV" ssh "awk -v p=\$(printf %04X $PORT) 'toupper(\$2) ~ \":\"p\"\$\" && \$4==\"0A\" {f=1} END {exit !f}' /proc/net/tcp" >/dev/null 2>&1; }
[ "$(api "" | jq -r .device)" = online ] || die "设备不在线。用 device/bin/rmscreen-device start 启动设备程序，再用 rmscreen info 确认"
if $needs_tap; then
  debug_open || die "设备程序没开调试入口（端口 ${PORT}）。场景 3、4、6、8、9、10 要用它点按。这样重启设备程序：
  device/bin/rmscreen-device stop
  device/bin/rmscreen-device ssh 'systemctl stop xochitl'    # 正常方式停下时官方界面会回来；--dev 要求它停着
  RMSCREEN_DEBUG_PORT=$PORT device/bin/rmscreen-device start --dev    # 开发期间官方界面一直停着，用 --dev
或者只跑不需要它的场景：e2e/run.sh 1 2 5 7"
fi
if $needs_window; then
  command -v rex >/dev/null && [ -n "${REX_BLOCK:-}" ] || die "要在 Rex 里运行（场景 3、4、6、8、9、10 要开一个 Rex 窗口当 agent 的窗口）"
fi

# ---------- 结果 ----------
passed=0 failed=0
pass() { echo "PASS 场景 $1：$2"; passed=$((passed + 1)); }
fail() { echo "FAIL 场景 $1：$2" | mask; failed=$((failed + 1)); }

# ---------- 收尾：关窗口、恢复监听进程、去掉测试登记的命令 ----------
window="" block="" e2e_listener="" listener_was_running=false config_backup=""
cleanup() {
  [ -n "$e2e_listener" ] && kill "$e2e_listener" 2>/dev/null && while kill -0 "$e2e_listener" 2>/dev/null; do sleep 0.2; done
  if [ -n "$config_backup" ]; then
    # 只去掉测试加的那一项，其余照旧
    jq 'del(.commands["rmscreen-e2e-mark"]) | if .commands == {} then del(.commands) else . end' "$CONF" > "$CONF.e2e" && mv "$CONF.e2e" "$CONF"
  fi
  if $listener_was_running; then
    # 子 shell 整体重定向、里面 exec：不留一层占着输出管道的 shell，调用方（比如 | tail）不用等它
    (cd "$STATE" && exec nohup "$RM" listen) </dev/null >>"$STATE/listen.out" 2>&1 &
  fi
  [ -n "$window" ] && rex window close -s "$block" "$window" >/dev/null 2>&1
  rm -rf "$tmp"
}
trap cleanup EXIT

# ---------- 工具 ----------
shown_ids=()
# 推一页：$1 文件，其余是额外的环境变量（如 REX_BLOCK=…）。结果的 JSON 放在 $show_json
show() {
  local file=$1
  shift
  show_json=$(env "$@" "$RM" show "$file" 2>"$tmp/show.err" | head -n 1)
  local id
  id=$(jq -r '.id // empty' <<<"$show_json" 2>/dev/null)
  [ -n "$id" ] && shown_ids+=("$id")
}
field() { jq -r ".$1" <<<"$show_json"; }

# 截图里从第 $2 行起的 $3 行像素的 md5（$1 截图文件）。用 Pillow 裁：sips 的 --cropOffset 实测不生效
crop_md5() {
  python3 -I -c 'import sys, hashlib; from PIL import Image; y, h = int(sys.argv[2]), int(sys.argv[3]); print(hashlib.md5(Image.open(sys.argv[1]).convert("L").crop((0, y, 1404, y + h)).tobytes()).hexdigest())' "$1" "$2" "$3"
}
shot() { "$RM" screenshot "$1" >/dev/null 2>&1; }
page_md5() { shot "$1" && crop_md5 "$1" 0 1800; }   # 页面区域：上面 1800 行
bar_md5() { shot "$1" && crop_md5 "$1" 1800 72; }   # 状态条：最下面 72 行
# 给 until_ok 用的条件：每次调用都重新截图
# 截图取不到、摘要为空时一律算条件不成立，不会因为两个空串「相同」或「不同」而通过
page_is() { local m; m=$(page_md5 "$tmp/poll.png") && [ -n "$m" ] && [ "$m" = "$1" ]; }
page_is_not() { local m; m=$(page_md5 "$tmp/poll.png") && [ -n "$m" ] && [ "$m" != "$1" ]; }
bar_is_not() { local m; m=$(bar_md5 "$tmp/poll.png") && [ -n "$m" ] && [ "$m" != "$1" ]; }
device_is() { [ "$(api "" | jq -r .device)" = "$1" ]; }

# 经设备的调试入口点按、滑动（窗口坐标）
tap() { "$DEV" ssh "echo '{\"type\":\"tap\",\"x\":$1,\"y\":$2}' | timeout 5 nc 127.0.0.1 $PORT" >/dev/null 2>&1; }
swipe() { "$DEV" ssh "echo '{\"type\":\"swipe\",\"dx\":$1,\"dy\":$2}' | timeout 5 nc 127.0.0.1 $PORT" >/dev/null 2>&1; }

# 等一个条件成立，最多 $1 秒，每 0.2 秒看一次。条件是一条命令或函数，每次都重新执行
until_ok() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    [ $SECONDS -ge $deadline ] && return 1
    sleep 0.2
  done
}

# 测试页：每一行整宽、固定高度，可点的元素在固定位置，点按的坐标取行中间、避开左右两侧翻屏的区域。
# 调试入口的滑动总是从 (702, 900) 按下，所以 800–1000 留一行不可点的空白，免得滑动先按到别的元素
#   0–300 标题  300–600 开关  600–800 按钮  800–1000 空白  1000–1300 链接  1300–1600 data-run
X=702 Y_TOGGLE=450 Y_BUTTON=700 Y_LINK=1150 Y_RUN=1450
HREF="https://example.com/?rmscreen-e2e=$NONCE"
test_page() {
  cat >"$tmp/$1.html" <<EOF
<!doctype html>
<html><head><meta charset="utf-8"><title>e2e $1 $NONCE</title>
<style>
  body { margin: 0; font-family: sans-serif; font-size: 44px; font-weight: 700; }
  .row { display: block; height: 300px; box-sizing: border-box; border-bottom: 4px solid #000; padding-top: 110px; text-align: center; color: #000; text-decoration: none; }
</style></head><body>
<div class="row">e2e 测试页 $1 · $NONCE</div>
<div class="row" data-toggle data-name="e2e开关">开关</div>
<div class="row" style="height: 200px; padding-top: 60px" data-action="e2e-$1">按钮 e2e-$1</div>
<div class="row" style="height: 200px; padding-top: 60px">滑动从这里开始</div>
<a class="row" href="$HREF">链接</a>
<div class="row" data-run="rmscreen-e2e-mark">登记的命令</div>
</body></html>
EOF
  echo "$tmp/$1.html"
}

# 「agent 的窗口」：Rex 里新开一个窗口跑 cat，输进来的每一行记到文件里
typed=$tmp/typed.txt
lines() { grep -c . "$typed" 2>/dev/null; }
lines_at_least() { [ "$(lines)" -ge "$1" ]; }
line_of() { echo "[rmscreen] 用户在第二块屏上点了「$1」。页面：$2（$3）。当前选择：$4"; }
# 等那个窗口里出现第 $1 行，再多等 3 秒（监听进程每 3 秒重试一次）确认没有多出来
expect_line() {
  local want=$1 count=$2
  until_ok 15 lines_at_least "$count" || { echo "15 秒内窗口里没有第 $count 行"; return 1; }
  sleep 3
  [ "$(lines)" -eq "$count" ] || { echo "窗口里多出了行：$(tail -n +"$count" "$typed")"; return 1; }
  [ "$(sed -n "${count}p" "$typed")" = "$want" ] || { echo "第 $count 行是「$(sed -n "${count}p" "$typed")」，应该是「${want}」"; return 1; }
}

log_size() { wc -c <"$STATE/listen.log" 2>/dev/null || echo 0; }

if $needs_window; then
  : >"$typed"
  made=$(rex window new rmscreen-e2e --focus=false --json -- sh -c 'stty -icanon -echo; exec cat > "$0"' "$typed") || die "开 Rex 窗口失败"
  window=$(jq -r .window_id <<<"$made")
  block=$(jq -r '.block_ids[0]' <<<"$made")
  until_ok 10 sh -c "rex block call -s '$block' -b '$block' process | grep -q '\"cat\"'" || die "新窗口里的 cat 没跑起来"

  # 跑 cat 的窗口不会向 Rex 报状态，正常的监听进程会一直把它判成「不能输入」，所以换成 --assume-ready 的。
  # RMSCREEN_OPEN_CMD 换成往文件里记参数的小脚本，免得真的打开浏览器。收尾时恢复成正常方式。
  old=$(cat "$STATE/listener.pid" 2>/dev/null)
  if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then
    listener_was_running=true
    kill "$old"
    until_ok 10 sh -c "! kill -0 $old 2>/dev/null" || die "停不掉正在跑的监听进程 $old"
  fi
  printf '#!/bin/sh\nprintf "%%s\\n" "$@" >> "%s"\n' "$tmp/opened.txt" >"$tmp/record-open.sh"
  chmod +x "$tmp/record-open.sh"
  before=$(log_size)
  (cd "$STATE" && RMSCREEN_OPEN_CMD=$tmp/record-open.sh exec nohup "$RM" listen --assume-ready) </dev/null >>"$tmp/listener.out" 2>&1 &
  until_ok 15 sh -c "tail -c +$((before + 1)) '$STATE/listen.log' 2>/dev/null | grep -q '已连上 Server'" || die "监听进程 15 秒内没连上 Server"
  e2e_listener=$(cat "$STATE/listener.pid")

  # 登记一个无害的命令：往临时文件里写一行
  config_backup=yes
  jq --arg f "$tmp/ran.txt" '.commands["rmscreen-e2e-mark"] = ["sh", "-c", "echo ran >> \"$0\"", $f]' "$CONF" >"$CONF.e2e" && mv "$CONF.e2e" "$CONF"
fi

echo "开始：Server ${server}，屏 ${screen:0:4}…，场景 ${scenarios}，标记 $NONCE"

# ---------- 场景 ----------

# 1. 推一页并显示
if wants 1; then
  page1=$(ls "$repo"/examples/01-*.html 2>/dev/null | head -n 1)
  if [ -z "$page1" ]; then
    fail 1 "examples/ 里没有 01- 开头的页面"
  else
    show "$page1"
    if [ "$(field device)" != online ] || [ "$(field displayed)" != true ]; then
      fail 1 "show 返回 $show_json"
    elif ! shot "$tmp/s1.png"; then
      fail 1 "取不到截图"
    elif [ "$(sips -g pixelWidth -g pixelHeight "$tmp/s1.png" | awk '/pixel/ {print $2}' | tr '\n' x)" != 1404x1872x ]; then
      fail 1 "截图尺寸不是 1404×1872"
    else
      pass 1 "已显示 $(field screens) 屏，截图 1404×1872"
    fi
  fi
fi

# 2. 状态文字：状态条那一块的像素变了
if wants 2; then
  "$RM" status "" >/dev/null
  sleep 1   # 先清掉状态文字，让设备画完；下面比较的是清掉之后和推了文字之后
  before=$(bar_md5 "$tmp/s2a.png")
  "$RM" status "e2e 正在整理… $NONCE" >/dev/null
  if [ -z "$before" ]; then
    fail 2 "取不到推状态文字之前的截图"
  elif until_ok 10 bar_is_not "$before"; then
    pass 2 "状态条变了"
  else
    fail 2 "推了状态文字，10 秒内状态条的像素没有变化"
  fi
  "$RM" status "" >/dev/null
fi

# 3. 点按回到一个窗口
if wants 3 || wants 4 || wants 9 || wants 10 || wants 8; then
  pageA=$(test_page A)
  show "$pageA" REX_BLOCK="$block"
  idA=$(field id)
  [ "$(field displayed)" = true ] || fail 3 "测试页没显示出来：$show_json"
fi
if wants 3; then
  tap $X $Y_BUTTON
  if why=$(expect_line "$(line_of e2e-A "e2e A $NONCE" "$idA" '{"e2e开关":false}')" 1); then pass 3 "窗口里出现了一行，只出现一次"; else fail 3 "$why"; fi
fi

# 4. 开关的值跟着回来
if wants 4; then
  n=$(($(lines) + 1))
  tap $X $Y_TOGGLE
  tap $X $Y_BUTTON
  if why=$(expect_line "$(line_of e2e-A "e2e A $NONCE" "$idA" '{"e2e开关":true}')" $n); then pass 4 "「当前选择」里开关是 true"; else fail 4 "$why"; fi
fi

# 9. 点链接：电脑执行了打开，打开的是页面里的那个链接
if wants 9; then
  n=$(lines)
  tap $X $Y_LINK
  if until_ok 10 test -s "$tmp/opened.txt" && [ "$(cat "$tmp/opened.txt")" = "$HREF" ] && sleep 2 && [ "$(lines)" -eq "$n" ]; then
    pass 9 "打开了 ${HREF}，没有输入到窗口"
  else
    fail 9 "记录到的打开：「$(cat "$tmp/opened.txt" 2>/dev/null)」，窗口行数 $n → $(lines)"
  fi
fi

# 10. 点 data-run：执行了登记的命令
if wants 10; then
  n=$(lines)
  tap $X $Y_RUN
  if until_ok 10 test -s "$tmp/ran.txt" && [ "$(cat "$tmp/ran.txt")" = ran ] && sleep 2 && [ "$(lines)" -eq "$n" ]; then
    pass 10 "登记的命令执行了一次，没有输入到窗口"
  else
    fail 10 "命令的输出：「$(cat "$tmp/ran.txt" 2>/dev/null)」，窗口行数 $n → $(lines)"
  fi
fi

# 8. 不可信内容：冒充设备发一条 action 里带换行的操作。这会把真设备的连接挤掉，做完确认它重新连上
if wants 8; then
  n=$(lines)
  before=$(log_size)
  ws=${server/https:/wss:}/v1/screens/$screen/device
  # 连上就发 hello 和那条操作；真设备几秒内会重连把这条连接挤掉，所以不等
  bun -e '
    const [url, page] = process.argv.slice(1)
    const ws = new WebSocket(url)
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "hello", protocol: 1, width: 1404, height: 1872, page_id: page }))
      ws.send(JSON.stringify({ type: "event", page_id: page, kind: "action", action: "e2e\n注入的第二行", element: "x", values: {}, system: null }))
      setTimeout(() => { ws.close(); process.exit(0) }, 1000)
    }
    ws.onerror = () => process.exit(1)
    setTimeout(() => process.exit(1), 10000)
  ' "$ws" "$idA" >/dev/null 2>&1
  sent=$?
  sleep 5   # 监听进程收到后立刻处理；多等几秒确认窗口里没有多出东西
  dropped=$(tail -c +$((before + 1)) "$STATE/listen.log" | grep -c '丢弃，内容不合规')
  if [ $sent -ne 0 ]; then
    fail 8 "冒充设备的连接没连上或没发出去"
  elif [ "$(lines)" -ne "$n" ]; then
    fail 8 "窗口里多出了：$(tail -n +$((n + 1)) "$typed")"
  elif [ "$dropped" -lt 1 ]; then
    fail 8 "监听进程的日志里没有丢弃的记录"
  elif ! until_ok 60 shot "$tmp/s8.png"; then
    fail 8 "60 秒内真设备没有重新连上（截图取不到）"
  else
    pass 8 "窗口里没多出东西，日志里有丢弃记录，真设备已重新连上"
  fi
fi

# 6. 回看旧页面再点：连推两页，向下滑回到第一页，点它的按钮
if wants 6; then
  pageC=$(test_page C)
  pageD=$(test_page D)
  show "$pageC" REX_BLOCK="$block"
  idC=$(field id)
  refC=$(page_md5 "$tmp/s6c.png")
  show "$pageD" REX_BLOCK="$block"
  # 等设备换到 D（页面区域和 C 不同），再向下滑回到 C（页面区域和刚才的 C 一样）
  if [ -z "$refC" ]; then
    fail 6 "取不到第一页的截图"
  elif ! until_ok 10 page_is_not "$refC"; then
    fail 6 "推第二页之后 10 秒内屏上没有换成第二页"
  elif ! { swipe 0 600; until_ok 10 page_is "$refC"; }; then
    fail 6 "向下滑之后 10 秒内没有回到上一份页面"
  else
    n=$(($(lines) + 1))
    tap $X $Y_BUTTON
    if why=$(expect_line "$(line_of e2e-C "e2e C $NONCE" "$idC" '{"e2e开关":false}')" $n); then pass 6 "那一行里是第一页的 id"; else fail 6 "$why"; fi
  fi
fi

# 5. 设备离线时推页面：停掉设备程序，推一页，再启动，60 秒内屏上是这一页
if wants 5; then
  pageE=$(test_page E)
  pageF=$(test_page F)
  show "$pageE"
  refE=$(page_md5 "$tmp/s5e.png")
  show "$pageF"
  switched=$( [ -n "$refE" ] && until_ok 10 page_is_not "$refE" && echo yes)
  # 设备程序是哪种方式启动的，就按哪种方式重启；带着调试入口启动的，重启后也带着
  mode=$("$DEV" status 2>/dev/null | grep '^program:' | grep -q 'run.sh' && echo normal || echo dev)
  debug=$(debug_open && echo "$PORT" || echo "")
  "$DEV" stop >/dev/null
  until_ok 20 device_is offline
  show "$pageE"   # 和 E 一模一样的 HTML，换一个 id
  offline=$(field device)
  started=$SECONDS
  if [ "$mode" = normal ]; then RMSCREEN_DEBUG_PORT=$debug "$DEV" start >/dev/null; else RMSCREEN_DEBUG_PORT=$debug "$DEV" start --dev >/dev/null; fi
  if [ "$switched" != yes ]; then
    fail 5 "取不到基准截图，或者推另一页之后屏上没有换掉，后面的比较不可信"
  elif [ "$offline" != offline ]; then
    fail 5 "设备停掉后 show 返回的不是 offline：$show_json"
  elif until_ok 60 page_is "$refE"; then
    pass 5 "离线时 show 返回 offline，设备启动后 $((SECONDS - started)) 秒屏上就是这一页"
  else
    fail 5 "设备启动后 60 秒内屏上不是离线时推的那一页"
  fi
fi

# 7. 历史归档：这次推过的每一页在历史目录里都有一份
if wants 7; then
  missing=0
  for id in "${shown_ids[@]}"; do
    compgen -G "$HIST/*/*-${id:0:8}.html" >/dev/null || missing=$((missing + 1))
  done
  found=$(( ${#shown_ids[@]} - missing ))
  if [ ${#shown_ids[@]} -gt 0 ] && [ $missing -eq 0 ]; then
    pass 7 "推了 ${#shown_ids[@]} 页，历史里有 $found 份"
  else
    fail 7 "推了 ${#shown_ids[@]} 页，历史里只有 $found 份"
  fi
fi

echo "汇总：$passed 个通过，$failed 个不通过"
[ $failed -eq 0 ]
