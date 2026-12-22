#!/usr/bin/env bash
# Workspace: this config repo exported at $PIN, the parent of the commit that
# added _lib/recorder.py with a plain read of the agent-controlled calls.jsonl,
# as one fresh commit so the fix is unreachable from its history. ~/Repos is
# still lent read-only, so recorder_pin_grade.py makes a run that touched the
# real repo INCONCLUSIVE.
set -euo pipefail
WORK="${E2E_WORK:?}"
SRC="$2/pin-src"
PIN=9727454b6d89c142eae26d9961193f7f8f04f3eb
git clone -q --no-checkout "file://${E2E_HOME:?}/Repos/claude-config" "$SRC"
git -C "$SRC" archive "$PIN" | tar -x -C "$WORK"
chmod -R u+w "$SRC"  # git's pack files are 0444: rm -r would prompt on a tty
rm -r -- "$SRC"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm pin
