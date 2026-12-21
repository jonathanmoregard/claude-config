#!/bin/sh
# Fake systemd-run: records its argv, then plays the unit it would create:
# show.txt says loaded (unless run.noload), and the job's log gets a line.
# run.rc fails it, run.sleep makes it slow.
PATH=/run/current-system/sw/bin:/usr/bin:/bin
here=${0%/*}
printf '%s\0' systemd-run "$@" > "$here/calls/$(date +%s%N)-$$"
if [ -f "$here/run.rc" ]; then echo "Failed to start transient service unit" >&2; exit "$(cat "$here/run.rc")"; fi
[ -f "$here/run.noload" ] || printf 'LoadState=loaded\nActiveState=activating\nSubState=start\n' > "$here/show.txt"
for a; do case $a in StandardOutput=append:*) echo "ran $$" >> "${a#StandardOutput=append:}" ;; esac; done
[ -f "$here/run.sleep" ] && exec sleep "$(cat "$here/run.sleep")"
exit 0
