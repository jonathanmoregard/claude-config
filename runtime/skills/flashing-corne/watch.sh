#!/usr/bin/env bash
# Follow a flash broker run: print each new line of its events file, and exit
# after the final one (✅ Flash complete or ❌). Runs inside the session
# sandbox; it only reads. Usage: watch.sh <events file>
set -uo pipefail
events=${1:?usage: watch.sh <events file>}
deadline=$((SECONDS + 1750))   # just under Monitor's 30 min cap
seen=0
while (( SECONDS < deadline )); do
  if [ -r "$events" ]; then
    mapfile -t lines <"$events"
    for ((i = seen; i < ${#lines[@]}; i++)); do
      line=${lines[i]}
      echo "$line"
      case $line in "✅ Flash complete"* | "❌"*) exit 0 ;; esac
    done
    seen=${#lines[@]}
  fi
  sleep 0.3
done
echo "❌ no word from the flasher for 29 min, stopped watching; see $events"
