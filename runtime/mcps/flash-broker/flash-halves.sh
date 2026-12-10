#!/usr/bin/env bash
# Flash both Corne halves (crkbd/rev1, Pro Micro caterina) with a hex the
# flash broker has already checked and copied. Runs outside the session
# sandbox as a systemd user unit, because the sandbox has no /dev/ttyACM*.
# It never compiles: qmk compile runs make on files the session can write,
# so compiling stays in the session's own sandbox.
# stdout carries only user-facing prompts (one per step); the unit appends it
# to the events file the session's Monitor follows. Everything else goes to $LOG.
# Env (all set by the broker): HEX, LOG, WAIT_S per half.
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
[ -f "$HEX" ] || failed "no hex at $HEX"
command -v avrdude >/dev/null || failed "avrdude not on PATH (declared in nixos-config hosts/tuxedo)"

shopt -s nullglob
prompt_left="👉 Cable in LEFT half, press reset."
prompt_right="👉 Move cable to RIGHT half, press reset."
for half in LEFT RIGHT; do
  [ "$half" = LEFT ] && echo "$prompt_left"
  ok=0; deadline=$((SECONDS + WAIT_S))
  while (( SECONDS < deadline )); do
    ports=(/dev/ttyACM*)
    if (( ${#ports[@]} )); then
      port=${ports[-1]}
      name=${half,,}
      echo "⏳ ${name^} half in bootloader, writing… keep the cable in."
      sleep 0.7   # let udev apply uaccess
      if timeout 40 avrdude -p atmega32u4 -c avr109 -P "$port" -U "flash:w:$HEX:i" >>"$LOG" 2>&1; then
        ok=1; break
      fi
      echo "👉 $half write failed, press reset again."   # retryable: not a final ❌
      while [ -e "$port" ]; do sleep 0.2; done
    fi
    sleep 0.2
  done
  (( ok )) || failed "$half: no bootloader within ${WAIT_S}s, stopped, see $LOG"
  while compgen -G '/dev/ttyACM*' >/dev/null; do sleep 0.2; done
  if [ "$half" = LEFT ]; then echo "✅ Left flashed. $prompt_right"; sleep 2; fi
done
echo "✅ Flash complete. Cable back to left half."
