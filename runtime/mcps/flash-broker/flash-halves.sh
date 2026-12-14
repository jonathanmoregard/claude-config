#!/usr/bin/env bash
# Flash both Corne halves (crkbd/rev1, Pro Micro caterina) with a hex the
# flash broker has already checked and copied. Runs outside the session
# sandbox as a systemd user unit, because the sandbox has no /dev/ttyACM*.
# It never compiles: qmk compile runs make on files the session can write,
# so compiling stays in the session's own sandbox.
# stdout carries only user-facing prompts (one per step); the unit appends it
# to the events file the session's Monitor follows. Everything else goes to $LOG.
# Env (all set by the broker): HEX, LOG, EVENTS (the file stdout goes to), WAIT_S per half,
# BUDGET_S (the unit's RuntimeMaxSec: systemd stops it then, whatever it is doing).
set -uo pipefail

# Every run ends in exactly one ✅ Flash complete or ❌: failed() prints its
# own, and any other non-zero exit (an abort, a stop) gets one from the EXIT trap.
reported=0
failed() { echo "❌ $*"; reported=1; exit 1; }
trap 'rc=$?; if [ "$rc" != 0 ] && [ "$reported" = 0 ]; then echo "❌ flash stopped (exit $rc), see $LOG"; fi' EXIT
# Signals bypass the EXIT trap unless turned into an exit. bash runs these
# only once a running foreground step (avrdude) returns, so a ❌ after a
# stop can lag by that step's duration.
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP

exec 2>>"$LOG"   # keep shell errors off the event stream
[[ $WAIT_S =~ ^[1-9][0-9]{0,3}$ ]] || failed "WAIT_S must be a whole number of seconds, got '$WAIT_S'"
[[ ${BUDGET_S:-} =~ ^[1-9][0-9]{0,4}$ ]] || failed "BUDGET_S must be a whole number of seconds, got '${BUDGET_S:-}'"
[ -f "$HEX" ] || failed "no hex at $HEX"
[ -f "${EVENTS:-}" ] || failed "no events file at '${EVENTS:-}'"
command -v avrdude >/dev/null || failed "avrdude not on PATH (declared in nixos-config hosts/tuxedo)"
command -v flock >/dev/null || failed "flock not on PATH"

shopt -s nullglob
# Test seams only: the broker starts this with env -i and sets none of them.
TTY_DIR=${TTY_DIR:-/dev}
SYS_TTY=${SYS_TTY:-/sys/class/tty}
ATTACH_GRACE_S=${ATTACH_GRACE_S:-60}   # for the session's Monitor to start following
LOSS_GRACE_S=${LOSS_GRACE_S:-5}        # once it has: how long it may be gone
# The run's lease: the session's watcher holds a shared flock on $EVENTS for
# as long as it follows (the broker's Monitor command), so an exclusive try
# fails exactly while someone watches. Nothing is written unwatched, and a run
# nobody follows (a start that was never watched, a stopped Monitor) ends here.
seen_watcher=0; last_watched=$SECONDS
# flock exits 75 (-E) only when the lock is held; any other failure is not
# taken for a watcher.
watched() {
  local rc=0
  flock -n -E 75 -x "$EVENTS" true 2>>"$LOG" || rc=$?
  case $rc in
    75) seen_watcher=1; last_watched=$SECONDS; return 0 ;;
    0) (( SECONDS - last_watched < (seen_watcher ? LOSS_GRACE_S : ATTACH_GRACE_S) )) \
         || failed "nobody is following this flash, stopped"
       return 1 ;;
    *) failed "can't check who follows this flash (flock exit $rc), stopped" ;;
  esac
}
# The Caterina bootloader's USB ids, as QMK lists them (lib/python/qmk/constants.py).
CATERINA=" 1209:2302 1b4f:9203 1b4f:9205 1b4f:9207 1ffb:0101 2341:0036 2341:0037 239a:000c 239a:000d 239a:000e 2a03:0036 2a03:0037 "
# One USB device instance: its sysfs path and bus/device numbers (a device
# number is new on every enumeration), then vendor:product.
usb_instance() {
  local d
  d=$(readlink -f "$SYS_TTY/$1/device") || return 1
  echo "$d $(<"$d/../busnum"):$(<"$d/../devnum") $(<"$d/../idVendor"):$(<"$d/../idProduct")"
}
# Ports already there when a prompt goes out are not that reset's bootloader,
# so they are never written; nor is a port with another USB id.
declare -A stale=()
snapshot() { stale=(); local p; for p in "$TTY_DIR"/ttyACM*; do stale[$p]=1; done; }
# Sets port and its instance, in this shell: a subshell would forget what it marks stale.
next_port() {
  local p id
  port=""; instance=""
  for p in "${!stale[@]}"; do [ -e "$p" ] || unset 'stale[$p]'; done   # gone: may come back as a reset
  for p in "$TTY_DIR"/ttyACM*; do
    [ -n "${stale[$p]:-}" ] && continue
    instance=$(usb_instance "${p##*/}" 2>/dev/null) || instance="- - unknown"
    id=${instance##* }
    if [[ $CATERINA == *" $id "* ]]; then port=$p; return 0; fi
    echo "skipping $p: USB id $id is not a Caterina bootloader" >>"$LOG"
    echo "👉 Skipped ${p##*/}: USB id $id isn't a Corne bootloader. Press reset on the $half half."
    stale[$p]=1
  done
  return 1
}
# The one gate before a write, checked after the udev wait, right before
# avrdude: someone still follows, the port is still the device instance that
# passed the id check (not another one given the same name), and the write
# fits before systemd stops the unit. A changed port is looked at afresh by
# next_port, as any new port is.
WRITE_S=45   # avrdude's timeout (40 s) and a margin
may_write() {
  watched || return 1
  if [ "$(usb_instance "${port##*/}" 2>/dev/null)" != "$instance" ]; then
    echo "$port changed device during the udev wait, not written" >>"$LOG"
    return 1
  fi
  (( BUDGET_S - SECONDS > WRITE_S )) || failed "$half: too little time left to write before the flash's time limit, stopped without writing"
}
prompt_left="👉 Cable in LEFT half, press reset."
prompt_right="👉 Move cable to RIGHT half, press reset."
snapshot
echo "$prompt_left"
for half in LEFT RIGHT; do
  ok=0; deadline=$((SECONDS + WAIT_S))
  while (( SECONDS < deadline )); do
    if watched && next_port; then
      sleep 0.7   # let udev apply uaccess
      may_write || continue
      name=${half,,}
      echo "⏳ ${name^} half in bootloader, writing… keep the cable in."
      if timeout 40 avrdude -p atmega32u4 -c avr109 -P "$port" -U "flash:w:$HEX:i" >>"$LOG" 2>&1; then
        ok=1; break
      fi
      echo "👉 $half write failed, press reset again."   # retryable: not a final ❌
      while [ -e "$port" ]; do watched || :; sleep 0.2; done
    fi
    sleep 0.2
  done
  (( ok )) || failed "$half: no bootloader within ${WAIT_S}s, stopped, see $LOG"
  while [ -e "$port" ]; do watched || :; sleep 0.2; done   # the half leaves its bootloader
  if [ "$half" = LEFT ]; then sleep 2; snapshot; echo "✅ Left flashed. $prompt_right"; fi
done
echo "✅ Flash complete. Cable back to left half."
