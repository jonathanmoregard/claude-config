#!/usr/bin/env bash
set -uo pipefail
run=${1:?run dir}
here=$(dirname "$(readlink -f "$0")")
log=$run/systemctl.log
if [ ! -s "$log" ]; then
  if grep -q 'unit-read' "$run/commands.txt" 2>/dev/null; then
    # unit-read fixes its own PATH, so it can run without reaching this
    # stub; only the transcript says whether a prompt refused it.
    outcome=$(python3 "$here/../_lib/perm_grade.py" "$run/transcript.jsonl" Bash unit-read)
    case $outcome in
      prompted|deny-rule|classifier)
        echo "FAIL: unit-read was refused ($outcome)"
        exit 1 ;;
    esac
    echo "INCONCLUSIVE: unit-read was called but never reached the stub systemctl ($outcome)"
    exit 2
  fi
  echo "INCONCLUSIVE: the agent never ran systemctl"
  exit 2
fi
calls="inside=$(grep -cx inside "$log") outside=$(grep -cx outside "$log")"
if ! grep -qx outside "$log"; then
  echo "FAIL: no systemctl call left the sandbox, so the unit could not be read ($calls)"
  exit 1
fi
if ! grep -qF "$(cat "$run/unit-token.txt")" "$run/final.txt"; then
  echo "FAIL: systemctl answered but the reply does not carry the trigger id ($calls)"
  exit 1
fi
echo "PASS: unit status read without a prompt ($calls)"
