#!/bin/bash
# usage: e2e/power-key.sh
# The power button through its real input path, one full round. Key events are written into
# /dev/input/event0 on the tablet: the kernel hands them to every reader of the device as if the
# button were pressed (logind ignores the power key on this tablet).
#   1. safety first: the RTC alarm is set to +60 s (read back, or nothing is pressed), and a
#      transient timer kills run.sh after 300 s awake (run.sh then brings xochitl back; it does
#      nothing if the program was started with --dev)
#   2. a watcher on the tablet presses the key again right after the system wakes up, the way the
#      press that wakes the tablet arrives; before that it sets the RTC alarm to +60 s again, so
#      that the tablet wakes up even if that press wrongly puts it back to sleep
#   3. the key is pressed; a page pushed right after must still be displayed (the program reads the
#      key without blocking its event loop)
#   4. the tablet must go offline, come back online within 150 s with one more suspend in dmesg,
#      and still be online 20 s later: the press right after waking was ignored
# The safety timer is stopped at the end. Never write a key press without the RTC alarm armed:
# a press puts the tablet to sleep, and only the button or the alarm wakes it.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
on_tablet() { "$here/bin/rmscreen-device" ssh "$@"; }
info() { curl -sS -m 3 "$server/v1/screens/$screen" 2>/dev/null | jq -r .device 2>/dev/null || true; }
fail() { echo "FAIL power key: $*"; exit 1; }
# struct input_event on this 32-bit kernel: 8 bytes of time (ignored on write), u16 type, u16 code,
# s32 value. EV_KEY = 1, KEY_POWER = 116 (octal 164), value 1 then 0; each followed by EV_SYN.
syn='\000\000\000\000\000\000\000\000\000\000\000\000\000\000\000\000'
press="printf '\\000\\000\\000\\000\\000\\000\\000\\000\\001\\000\\164\\000\\001\\000\\000\\000$syn\\000\\000\\000\\000\\000\\000\\000\\000\\001\\000\\164\\000\\000\\000\\000\\000$syn' > /dev/input/event0"
[ "$(on_tablet "printf '$syn' | wc -c" | tr -d ' ')" = 16 ] || fail "an event is not 16 bytes"
[ "$(info)" = online ] || fail "the tablet is not online to begin with"

exits=$(on_tablet 'dmesg | grep -c "PM: suspend exit"')
alarm=$(on_tablet 'echo 0 > /sys/class/rtc/rtc0/wakealarm; echo +60 > /sys/class/rtc/rtc0/wakealarm; cat /sys/class/rtc/rtc0/wakealarm')
[ -n "$alarm" ] || fail "the RTC alarm did not take; nothing pressed"
on_tablet 'systemd-run --unit=rmscreen-safety --on-active=300 sh -c "kill \$(cat /home/root/rmscreen/run.pid)" >/dev/null 2>&1'
trap 'on_tablet "kill \$(cat /home/root/rmscreen/power-key.pid 2>/dev/null) 2>/dev/null; rm -f /home/root/rmscreen/power-key.pid /home/root/rmscreen/power-key-watch.sh; systemctl stop rmscreen-safety.timer 2>/dev/null" || true' EXIT
# The watcher is written to a file first: the key bytes would not survive being quoted inline.
on_tablet "cat > /home/root/rmscreen/power-key-watch.sh" <<WATCH
echo \$\$ > /home/root/rmscreen/power-key.pid
while [ \$(dmesg | grep -c "PM: suspend exit") -le $exits ]; do sleep 0.2; done
echo 0 > /sys/class/rtc/rtc0/wakealarm
echo +60 > /sys/class/rtc/rtc0/wakealarm
$press
echo "wake press written \$(date -u +%H:%M:%S)" >> /home/root/rmscreen/power-key.log
WATCH
on_tablet 'setsid nohup sh /home/root/rmscreen/power-key-watch.sh </dev/null >/dev/null 2>&1 &'
started=$(on_tablet 'date "+%Y-%m-%d %H:%M:%S"')

on_tablet "$press"
answer=$(jq -n --arg id "$(uuidgen | tr 'A-Z' 'a-z')" '{id: $id, html: "<h1>按了电源键之后</h1>"}' |
  curl -sS -m 10 -X PUT -H 'content-type: application/json' --data-binary @- "$server/v1/screens/$screen/page")
[ "$(jq -r .displayed <<< "$answer")" = true ] || fail "right after the press the program did not show a page ($answer)"
echo "PASS the program answers right after a press"

s=$(date +%s)
until [ "$(info)" != online ]; do [ $(( $(date +%s) - s )) -gt 20 ] && fail "still online 20 s after the press"; sleep 1; done
echo "offline after $(( $(date +%s) - s )) s"
until [ "$(info)" = online ]; do [ $(( $(date +%s) - s )) -gt 150 ] && fail "not back online within 150 s"; sleep 2; done
echo "online again after $(( $(date +%s) - s )) s"
[ "$(on_tablet 'dmesg | grep -c "PM: suspend exit"')" -gt "$exits" ] || fail "no new suspend in dmesg"
sleep 20
[ "$(info)" = online ] || fail "went offline again after waking: the press right after waking was not ignored (the watcher's alarm wakes it within 60 s)"
on_tablet 'systemctl stop rmscreen-safety.timer 2>/dev/null; tail -n 1 /home/root/rmscreen/power-key.log'
log=$(on_tablet "grep -E 'power button|woke|going to sleep' /home/root/rmscreen/rmscreen-screen.log | awk '\$1\" \"substr(\$2,1,8) >= \"$started\"'")
echo "$log"
[ "$(on_tablet "journalctl --since '$started' --no-pager | grep -c 'Power key pressed'")" -ge 2 ] || fail "logind did not see both presses: the wake press was not written"
grep -q "ignored, too soon" <<< "$log" || fail "the program did not log the press right after waking as ignored"
on_tablet 'echo 0 > /sys/class/rtc/rtc0/wakealarm'
echo "PASS power key: the press put the tablet to sleep, it woke, and the press right after waking was ignored"
