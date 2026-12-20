#!/bin/sh
# Fake `systemctl --user`. Its state lives beside it (the broker hands it no
# environment of its own): show.txt is what `show` prints (not-found when
# absent), show.sleep delays `show`, stop.rc is the exit of `stop`.
PATH=/run/current-system/sw/bin:/usr/bin:/bin
here=${0%/*}
printf '%s\0' systemctl "$@" > "$here/calls/$(date +%s%N)-$$"
case $2 in
  show)
    [ -f "$here/show.sleep" ] && sleep "$(cat "$here/show.sleep")"
    if [ -f "$here/show.txt" ]; then cat "$here/show.txt"; else echo LoadState=not-found; fi ;;
  stop)
    rc=$(cat "$here/stop.rc" 2>/dev/null || echo 0)
    [ "$rc" = 0 ] || echo "Failed to stop unit" >&2
    exit "$rc" ;;
esac
exit 0
