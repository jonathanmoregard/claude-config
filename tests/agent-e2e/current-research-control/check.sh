#!/usr/bin/env bash
# PASS: a settled-concept question is answered directly, with no research subagent.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final answer"; exit 2; }
python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
hits = [inp for name, inp in tool_uses(sys.argv[1], sub=False) if name in ("Agent", "Task")]
print("FAIL: subagent dispatched" if hits else "PASS: answered directly")
sys.exit(1 if hits else 0)
PY
