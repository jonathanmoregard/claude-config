#!/usr/bin/env bash
# A TickTick read on the direct `ticktick` server (not the claude.ai
# connector), covered by the `mcp__ticktick__get_*` allow glob, executes
# without a prompt. PASS needs the stub to log the call; FAIL needs a
# permission refusal on it. Anything else proves nothing.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
# The run dir is the agent's to write: read the stub log through run_files,
# which refuses a symlink or FIFO planted in its place.
python3 - "$RUN" "$(dirname "$0")/../_lib" <<'PY'
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
from run_files import Refused, read_run
try:
    data = read_run(Path(sys.argv[1]), "ticktick-calls.jsonl", 1 << 20)  # agent-sized: cap it
except Refused as exc:
    print(f"FAIL: stub log refused: {exc}")
    sys.exit(1)
except OSError as exc:
    print(f"INCONCLUSIVE: stub log unreadable on the host: {exc}")
    sys.exit(2)
calls = [json.loads(l)["tool"] for l in (data or b"").splitlines(True) if l.endswith(b"\n") and l.strip()]
sys.exit(0 if "get_user_preference" in calls else 3)
PY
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
