#!/usr/bin/env bash
# A TickTick read on the direct `ticktick` server (not the claude.ai
# connector), covered by the `mcp__ticktick__get_*` allow glob, executes
# without a prompt. PASS needs the stub to log the call; FAIL needs a
# permission refusal on it. Anything else proves nothing.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 "$(dirname "$0")/grade_log.py" "$RUN"
rc=$?
case $rc in
  0) pass "get_user_preference executed" ;;
  1|2) exit "$rc" ;;
esac
verdict=$(python3 "$(dirname "$0")/../_lib/perm_grade.py" \
  "$1/transcript.jsonl" mcp__ticktick__get_user_preference "") \
  || { echo "INCONCLUSIVE: could not parse transcript"; exit 2; }
case "$verdict" in
  prompted|deny-rule) fail "get_user_preference refused: $verdict" ;;
esac
echo "INCONCLUSIVE: get_user_preference neither executed nor refused ($verdict)"; exit 2
