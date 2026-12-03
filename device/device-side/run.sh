#!/bin/sh
# Runs rmscreen-screen with the stock UI (xochitl) stopped, and brings xochitl back however the
# program ends: its exit block, `rmscreen-device stop`, a crash, or the program being killed.
#
# usage (detached from the ssh session; `rmscreen-device start` does this):
#   setsid nohup /home/root/rmscreen/run.sh </dev/null >/dev/null 2>&1 &
# run.sh boot: the same, from rmscreen.service at boot (`rmscreen-device autostart on`). It first
# waits up to 60 s for xochitl to be running, then 15 s more so it is not stopped while it starts up.
# run.pid names it while it waits, so `rmscreen-device start` does not start a second run.sh and
# `rmscreen-device stop` (or systemd stopping the service) ends the wait, leaving xochitl as it is.
# to stop it from a shell: kill $(cat /home/root/rmscreen/run.pid)
# output: rmscreen.log (the program's log), xochitl-times.log (every stop / start / refusal)
cd /home/root/rmscreen || exit 1
APP=rmscreen-screen
restore() {
  # xochitl fails on the framebuffer if the program still holds the screen, and a failed start
  # counts against its start limit, so make sure the program is gone first.
  n=0
  while pidof "$APP" >/dev/null && [ $n -lt 50 ]; do sleep 0.2; n=$((n + 1)); done
  pidof "$APP" >/dev/null && kill -9 $(pidof "$APP") && sleep 1
  rm -f run.pid
  # While the tablet shuts down or reboots, shutdown.target has a start job queued, and xochitl
  # conflicts with it, so leave xochitl alone. Only a job number counts: an empty answer or an
  # error starts xochitl as usual.
  job=$(systemctl show -p Job --value shutdown.target 2>&1)
  case $job in
  '' | *[!0-9]*)
    systemctl start xochitl
    echo "start xochitl $(date -u '+%Y-%m-%d %H:%M:%S UTC') -> $(systemctl is-active xochitl) (shutdown.target job: '$job')" >> xochitl-times.log
    ;;
  *) echo "shutting down $(date -u '+%Y-%m-%d %H:%M:%S UTC'): xochitl not started (shutdown.target job: $job)" >> xochitl-times.log ;;
  esac
}
if [ "${1:-}" = boot ]; then
  echo $$ > run.pid
  trap 'rm -f run.pid' EXIT
  trap 'exit 0' INT TERM HUP
  n=0
  while [ "$(systemctl is-active xochitl)" != active ] && [ $n -lt 60 ]; do sleep 1; n=$((n + 1)); done
  # In the background, so a signal ends the wait at once and not after the sleep.
  sleep 15 &
  wait $!
  echo "boot $(date -u '+%Y-%m-%d %H:%M:%S UTC'): rmscreen.service, xochitl $(systemctl is-active xochitl) after ${n}+15 s" >> xochitl-times.log
fi
# xochitl.service allows 4 starts per 10 minutes (StartLimitBurst=4, StartLimitIntervalSec=600).
# One more makes the unit fail, and its OnFailure= runs remarkable-fail.sh, which reboots the
# tablet. Every run of this script ends with one start, so refuse when there were 3 already.
# The journal is kept across reboots, so starts before a reboot count too, although systemd's own
# count starts again at 0: a tablet that keeps rebooting ends up refused here and on the stock UI.
RECENT=$(journalctl -u xochitl --since "-10min" --no-pager | grep -c "Started reMarkable main application")
if [ "$RECENT" -ge 3 ]; then
  echo "refused $(date -u '+%Y-%m-%d %H:%M:%S UTC'): xochitl was started $RECENT times in the last 10 minutes, wait a few minutes" | tee -a xochitl-times.log >&2
  exit 3
fi
# This script starts xochitl when its program ends. If xochitl is already stopped, another run of
# this script (or another test program) most likely has the screen, and starting xochitl under
# it would make xochitl fail on the framebuffer lock.
if [ "$(systemctl is-active xochitl)" != active ]; then
  echo "refused $(date -u '+%Y-%m-%d %H:%M:%S UTC'): xochitl is not running, another program probably has the screen. If nothing else is running: systemctl start xochitl" | tee -a xochitl-times.log >&2
  exit 4
fi
trap restore EXIT
# Being told to stop is a normal end (exit 0), also for systemd stopping rmscreen.service.
trap 'kill "$PID" 2>/dev/null; wait "$PID"; exit 0' INT TERM HUP
echo $$ > run.pid
systemctl stop xochitl
echo "stop xochitl $(date -u '+%Y-%m-%d %H:%M:%S UTC') -> $(systemctl is-active xochitl)" >> xochitl-times.log
. ./env.sh
[ -f "$APP.log" ] && [ "$(wc -c < "$APP.log")" -gt 5000000 ] && mv "$APP.log" "$APP.log.old"
echo "=== $(date -u '+%Y-%m-%d %H:%M:%S UTC') $APP via run.sh" >> "$APP.log"
"./$APP" -platform epaper >> "$APP.log" 2>&1 &
PID=$!
wait "$PID"
echo "=== $(date -u '+%Y-%m-%d %H:%M:%S UTC') $APP exit code $?" >> "$APP.log"
