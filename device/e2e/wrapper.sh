#!/bin/bash
# usage: e2e/wrapper.sh exit | stop | kill
# One round of the wrapper script run.sh: xochitl must be running. Starts the program with
# `rmscreen-device start` (debug input on RMSCREEN_DEBUG_PORT, default 7777), checks xochitl
# stopped, ends the program one way, and passes when the program is gone and xochitl is active
# again within 20 s:
#   exit  the exit block in the status bar (a tap through the debug input)
#   stop  `rmscreen-device stop` from the computer
#   kill  `kill -9` of the program (a crash, as far as run.sh can tell)
# Every round uses one of xochitl's 4 starts per 10 minutes; run.sh refuses at 3, and then this
# script prints the refusal and fails.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
dev="$here/bin/rmscreen-device"
export RMSCREEN_DEBUG_PORT=${RMSCREEN_DEBUG_PORT:-7777}
fail() { echo "FAIL wrapper $1: $2"; exit 1; }
on_tablet() { "$dev" ssh "$@"; }
[ "$(on_tablet 'systemctl is-active xochitl')" = active ] || fail "$1" "xochitl is not running to begin with"
echo "xochitl starts in the last 10 minutes: $(on_tablet 'journalctl -u xochitl --since "-10min" --no-pager | grep -c "Started reMarkable main application"')"
"$dev" start || fail "$1" "did not start"
[ "$(on_tablet 'systemctl is-active xochitl')" = inactive ] || fail "$1" "xochitl still running while the program runs"
sleep 5
case $1 in
exit) on_tablet "echo '{\"type\":\"tap\",\"x\":1314,\"y\":1836}' | timeout 5 nc 127.0.0.1 $RMSCREEN_DEBUG_PORT" >/dev/null ;;
stop) "$dev" stop ;;
kill) on_tablet 'kill -9 $(pidof rmscreen-screen)' ;;
*) fail "$1" "unknown way to end" ;;
esac
for _ in $(seq 20); do
  [ "$(on_tablet 'pidof rmscreen-screen >/dev/null && echo running; test -f /home/root/rmscreen/run.pid && echo pid; systemctl is-active xochitl' | tr '\n' ' ')" = "active " ] && break
  sleep 1
done
on_tablet 'tail -n 2 /home/root/rmscreen/xochitl-times.log; grep "^===" /home/root/rmscreen/rmscreen-screen.log | tail -n 1'
[ "$(on_tablet 'systemctl is-active xochitl')" = active ] || fail "$1" "xochitl did not come back"
! on_tablet 'pidof rmscreen-screen' >/dev/null || fail "$1" "the program is still running"
echo "PASS wrapper $1: program gone, xochitl active"
