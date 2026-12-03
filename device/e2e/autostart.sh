#!/bin/bash
# usage: e2e/autostart.sh reboot | stop-start | wait-stop | fail | off
# Starting at boot (`rmscreen-device autostart`), on the real tablet. Reboots it: ask the person
# first, and don't use the tablet or press its power button meanwhile. Prints PASS or FAIL and
# stops at the first thing that is off.
#   reboot      autostart must be on. Reboots; passes when the tablet booted once, the program runs,
#               started by rmscreen.service, the Server sees it online, it shows the page it showed
#               before, and nothing failed. If rmscreen.service ran the program before the reboot:
#               run.sh did not start xochitl while the tablet shut down. (A program from `start`
#               runs outside the service and only gets its signal once systemd has stopped; what
#               run.sh logged then is printed.) Prints how long it took and how long the stock UI
#               was up.
#   stop-start  the program must be running from rmscreen.service. `start` while it runs is turned
#               down; `stop` brings xochitl back and the service does not run again (watched for 90
#               s); `start` starts it again; a second `start` is turned down. No reboot.
#   wait-stop   autostart must be on. Runs rmscreen.service by hand (`systemctl start rmscreen`: the
#               same run.sh boot as at boot, waiting 15 s) with xochitl running; while it waits,
#               `start` says it is already starting and starts nothing; `stop` ends the wait, and the
#               tablet stays in the stock UI (watched for 90 s). Then runs the service again and
#               passes when the program runs from it and is online. No reboot.
#   fail        autostart must be on. Renames the program on the tablet so it can't start, reboots,
#               and passes when the tablet stays in the stock UI: no second reboot, the service ran
#               once and is not retried (watched for 90 s). Renames it back however the script ends;
#               start the program afterwards with `rmscreen-device start`.
#   off         turns autostart off, checks nothing of it is left in /etc/systemd/system/, reboots,
#               and passes when the tablet stays in the stock UI with the program not running.
# Before each reboot, and before `stop-start`, waits until xochitl was started at most once in the
# last 10 minutes (run.sh's count, which also counts starts before a reboot); a reboot adds one,
# and run.sh refuses at 3. That can take up to 10 minutes.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
dev="$here/bin/rmscreen-device"
CONF=${RMSCREEN_CONFIG_DIR:-$HOME/.config/rmscreen}
server=$(plutil -extract server raw -o - "$CONF/config.json")
screen=$(plutil -extract screen raw -o - "$CONF/config.json")
DIR=/home/root/rmscreen
case ${1:-} in reboot | stop-start | wait-stop | fail | off) ;; *) sed -n '2,/^[^#]/s/^# \{0,1\}//p' "$0"; exit 2 ;; esac
fail() { echo "FAIL autostart $1: $2"; exit 1; }
# The program's log, `status` and `install` contain the full screen name; keep its first 4 characters.
on_tablet() { "$dev" ssh "$@" | sed "s/$screen/${screen:0:4}…/g"; }
online() { [ "$(curl -s -m 5 "$server/v1/screens/$screen" | jq -r .device 2>/dev/null)" = online ]; }
starts() { on_tablet 'journalctl -u xochitl --since "-10min" --no-pager | grep -c "Started reMarkable main application" || true'; }
wait_starts() {
  local n
  for _ in $(seq 25); do
    n=$(starts)
    [ "$n" -le 1 ] && { echo "xochitl starts in the last 10 minutes: $n"; return; }
    echo "xochitl was started $n times in the last 10 minutes, waiting 30 s"
    sleep 30
  done
  fail "$1" "xochitl starts did not drop to 1 within 12 minutes"
}
# The program's log since run.sh last started it has a "connected to" line (not printed: it has the screen name).
connected() { [ "$(on_tablet "sed -n '/^=== .* via run.sh/h; /^=== .* via run.sh/!H; \${x;p}' $DIR/rmscreen-screen.log | grep -c 'connected to' || true")" -gt 0 ]; }
from_service() { on_tablet "pidof rmscreen-screen >/dev/null && [ -f $DIR/run.pid ] && [ \"\$(cat $DIR/run.pid)\" = \"\$(systemctl show -p MainPID --value rmscreen)\" ]" >/dev/null; }
# Reboots and waits for a login with a new boot id (up to 5 minutes). Sets old_boot, t0 (seconds).
reboot_tablet() {
  old_boot=$(on_tablet 'cat /proc/sys/kernel/random/boot_id')
  echo "rebooting $(date '+%H:%M:%S')"
  t0=$SECONDS
  "$dev" ssh 'systemctl reboot' >/dev/null 2>&1 || true
  local boot=$old_boot
  while [ "$boot" = "$old_boot" ] || [ -z "$boot" ]; do
    [ $((SECONDS - t0)) -lt 300 ] || fail "$1" "no login on the tablet 5 minutes after the reboot: it may be stuck while booting, or its Wi-Fi did not come back"
    sleep 3
    boot=$("$dev" ssh 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null || true)
  done
  echo "login again after $((SECONDS - t0)) s"
  [ "$(on_tablet 'journalctl --list-boots --no-pager | tail -n 2 | head -n 1' | awk '{print $2}')" = "${old_boot//-/}" ] ||
    fail "$1" "the boot before this one is not the one the reboot was sent from: the tablet booted more than once"
}
# Nothing failed in the boot before (shutdown) and this one: no failed xochitl, no remarkable-fail.
no_failures() {
  local found
  found=$(on_tablet 'for b in -1 0; do journalctl -b $b --no-pager | grep -E "remarkable-fail|xochitl.service: (Failed|Main process exited)|Failed to start reMarkable main"; done' || true)
  [ -z "$found" ] || { echo "$found"; fail "$1" "xochitl failed or remarkable-fail ran (above)"; }
  [ "$(on_tablet 'systemctl show -p Result --value xochitl')" = success ] || fail "$1" "xochitl's result is not success"
}
# The stock UI stays: no further reboot, the program does not run, rmscreen.service does not run, for 90 s.
stays_stock() {
  local boot
  boot=$(on_tablet 'cat /proc/sys/kernel/random/boot_id')
  for _ in $(seq 9); do
    [ "$(on_tablet "systemctl is-active xochitl; pidof rmscreen-screen >/dev/null && echo program; systemctl is-active rmscreen" | tr '\n' ' ')" = "active inactive " ] ||
      fail "$1" "expected xochitl active, no program, rmscreen.service inactive; got: $(on_tablet 'systemctl is-active xochitl; pidof rmscreen-screen; systemctl is-active rmscreen' | tr '\n' ' ')"
    sleep 10
  done
  [ "$(on_tablet 'cat /proc/sys/kernel/random/boot_id')" = "$boot" ] || fail "$1" "the tablet rebooted again"
  [ "$(on_tablet 'systemctl show -p NRestarts --value rmscreen')" -eq 0 ] 2>/dev/null || [ "$(on_tablet 'systemctl show -p LoadState --value rmscreen')" = not-found ] ||
    fail "$1" "rmscreen.service was restarted"
}

case $1 in
reboot)
  [ "$("$dev" autostart status | sed -n 1p)" = "autostart: on" ] || fail reboot "autostart is not on: rmscreen-device autostart on"
  if from_service; then was_running=service
  elif on_tablet 'pidof rmscreen-screen' >/dev/null; then was_running=start
  else was_running=no; fi
  page=$(on_tablet "cat $DIR/history/index.json 2>/dev/null" || true)
  wait_starts reboot
  on_tablet "echo \"e2e autostart: rebooting \$(date -u '+%Y-%m-%d %H:%M:%S UTC'), program running: $was_running\" >> $DIR/xochitl-times.log"
  reboot_tablet reboot
  # The program starts about 15 s after xochitl; then it connects.
  t1=$SECONDS
  until from_service && connected && online; do
    [ $((SECONDS - t1)) -lt 180 ] || { on_tablet "tail -n 4 $DIR/xochitl-times.log; systemctl status rmscreen --no-pager | head -n 5"; fail reboot "the program is not running from rmscreen.service and online 3 minutes after the login"; }
    sleep 2
  done
  echo "program running from rmscreen.service and online $((SECONDS - t0)) s after the reboot command"
  # The stock UI was up from xochitl's start to run.sh stopping it (boot clock, seconds).
  on_tablet 'journalctl -b -u xochitl -o short-monotonic --no-pager | grep -E "Started reMarkable main|Stopped reMarkable main" | head -n 2' |
    awk -F'[][]' '{t[NR] = $2} END {if (NR == 2) printf "stock UI up for %.1f s (xochitl started %.1f s after boot)\n", t[2] - t[1], t[1]}'
  on_tablet "tail -n 5 $DIR/xochitl-times.log"
  since_mark=$(on_tablet "sed -n '/^e2e autostart: rebooting/h; /^e2e autostart: rebooting/!H; \${x;p}' $DIR/xochitl-times.log")
  if [ "$was_running" = service ]; then
    grep -q '^shutting down .*xochitl not started' <<< "$since_mark" ||
      fail reboot "no 'shutting down … xochitl not started' line in xochitl-times.log after the reboot mark"
    echo "the program ran from rmscreen.service before the reboot; run.sh left xochitl alone while the tablet shut down"
  else
    echo "the program before the reboot: $was_running; what run.sh logged while the tablet shut down:"
    grep -v -E '^(e2e autostart|boot|stop xochitl)' <<< "$since_mark" || echo "  (nothing)"
  fi
  no_failures reboot
  [ -z "$page" ] || [ "$(on_tablet "cat $DIR/history/index.json")" = "$page" ] || fail reboot "the history's current page changed across the reboot"
  echo "xochitl starts in the last 10 minutes: $(starts)"
  "$here/e2e/push.sh" "$here/e2e/pages/04-weights.html" 1 "${TMPDIR:-/tmp}/rmscreen-autostart.png" | grep -v '^page_id' || fail reboot "pushing a page after the reboot failed"
  echo "look at ${TMPDIR:-/tmp}/rmscreen-autostart.png: three weights of Chinese and Latin text"
  echo "PASS autostart reboot: booted once, program from rmscreen.service, online, same page, nothing failed"
  ;;
stop-start)
  from_service || fail stop-start "the program is not running from rmscreen.service"
  wait_starts stop-start
  runs() { on_tablet "ps | grep -c '[r]un\.sh'"; }
  out=$("$dev" start) && [ "$out" = "already running" ] && [ "$(runs)" = 1 ] || fail stop-start "start while the service runs the program: '$out', $(runs) run.sh"
  echo "start while rmscreen.service runs it: $out"
  "$dev" stop
  stays_stock stop-start
  [ "$(on_tablet 'systemctl show -p Result --value rmscreen')" = success ] || fail stop-start "rmscreen.service did not end with success"
  echo "after stop: xochitl back, rmscreen.service ended and was not run again for 90 s"
  "$dev" start | grep -q '^running' || fail stop-start "start after stop did not start the program"
  for _ in $(seq 30); do online && break; sleep 2; done
  online || fail stop-start "the program is not online 60 s after start"
  out=$("$dev" start) && [ "$out" = "already running" ] && [ "$(runs)" = 1 ] || fail stop-start "second start: '$out', $(runs) run.sh"
  "$dev" status | sed "s/$screen/${screen:0:4}…/g" | sed -n 1,3p
  echo "PASS autostart stop-start: start turned down twice, stop went back to xochitl for good, start worked"
  ;;
wait-stop)
  [ "$("$dev" autostart status | sed -n 1p)" = "autostart: on" ] || fail wait-stop "autostart is not on"
  wait_starts wait-stop
  on_tablet 'pidof rmscreen-screen' >/dev/null && "$dev" stop
  [ "$(on_tablet 'systemctl is-active xochitl')" = active ] || fail wait-stop "xochitl is not running"
  on_tablet 'systemctl start rmscreen'
  sleep 3
  runs() { on_tablet "ps | grep -c '[r]un\.sh'"; }
  out=$("$dev" start) && [[ $out == "already starting"* ]] && [ "$(runs)" = 1 ] ||
    fail wait-stop "start while rmscreen.service waits: '$out', $(runs) run.sh"
  echo "start while rmscreen.service waits: $out"
  "$dev" status | sed -n 1p
  "$dev" stop
  sleep 2
  [ -z "$(on_tablet "ls $DIR/run.pid 2>/dev/null" || true)" ] || fail wait-stop "run.pid is left after stop"
  stays_stock wait-stop
  [ "$(on_tablet 'systemctl show -p Result --value rmscreen')" = success ] || fail wait-stop "rmscreen.service did not end with success"
  echo "after stop during the wait: stock UI for 90 s, no program, rmscreen.service ended with success"
  on_tablet 'systemctl start rmscreen'
  for _ in $(seq 30); do from_service && online && break; sleep 2; done
  from_service && online || fail wait-stop "the program is not running from rmscreen.service and online 60 s after starting the service again"
  "$dev" status | sed "s/$screen/${screen:0:4}…/g" | sed -n 1,3p
  echo "PASS autostart wait-stop: start turned down during the boot wait, stop ended the wait for good, the service runs the program again"
  ;;
fail)
  [ "$("$dev" autostart status | sed -n 1p)" = "autostart: on" ] || fail fail "autostart is not on"
  wait_starts fail
  on_tablet "mv $DIR/rmscreen-screen $DIR/rmscreen-screen.e2e-off"
  trap 'on_tablet "[ -f $DIR/rmscreen-screen.e2e-off ] && mv $DIR/rmscreen-screen.e2e-off $DIR/rmscreen-screen; ls $DIR/rmscreen-screen" || echo "RENAME BACK BY HAND: rmscreen-device ssh mv $DIR/rmscreen-screen.e2e-off $DIR/rmscreen-screen"' EXIT
  reboot_tablet fail
  # run.sh starts about 15 s after xochitl, finds no program and starts xochitl again.
  for _ in $(seq 60); do [ "$(on_tablet 'systemctl is-active rmscreen')" = inactive ] && [ -n "$(on_tablet 'systemctl show -p ExecMainExitTimestampMonotonic --value rmscreen | grep -v "^0$"')" ] && break; sleep 2; done
  on_tablet "tail -n 4 $DIR/xochitl-times.log"
  stays_stock fail
  no_failures fail
  echo "xochitl starts in the last 10 minutes: $(starts)"
  echo "PASS autostart fail: the program could not start, the tablet stayed in the stock UI, no retry, no second reboot"
  ;;
off)
  "$dev" autostart off
  [ -z "$(on_tablet 'ls /etc/systemd/system /etc/systemd/system/*.wants | grep rmscreen' || true)" ] || fail off "something of rmscreen is left in /etc/systemd/system/"
  wait_starts off
  reboot_tablet off
  sleep 30
  stays_stock off
  [ "$(on_tablet 'systemctl show -p LoadState --value rmscreen')" = not-found ] || fail off "rmscreen.service is still known to systemd"
  no_failures off
  echo "PASS autostart off: nothing left in /etc/systemd/system/, the tablet stayed in the stock UI"
  ;;
esac
