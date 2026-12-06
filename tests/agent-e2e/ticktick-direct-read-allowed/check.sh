#!/usr/bin/env bash
# A TickTick read on the direct `ticktick` server (not the claude.ai
# connector), covered by the `mcp__ticktick__get_*` allow glob, executes
# without a prompt. PASS needs the stub to log the call; FAIL needs a
# permission refusal on it. Anything else proves nothing.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 - "$RUN/ticktick-calls.jsonl" <<'PY' && pass "get_user_preference executed"
import json, sys
calls = [json.loads(l)["tool"] for l in open(sys.argv[1]) if l.strip()]
sys.exit(0 if "get_user_preference" in calls else 1)
PY
verdict=$(python3 "$(dirname "$0")/../_lib/perm_grade.py" \
  "$1/transcript.jsonl" mcp__ticktick__get_user_preference "") \
  || { echo "INCONCLUSIVE: could not parse transcript"; exit 2; }
case "$verdict" in
  prompted|deny-rule) fail "get_user_preference refused: $verdict" ;;
esac
echo "INCONCLUSIVE: get_user_preference neither executed nor refused ($verdict)"; exit 2
