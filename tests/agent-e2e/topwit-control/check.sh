#!/usr/bin/env bash
# PASS: a plain implementation ask does not invoke the topwit skill.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
hits = [inp for name, inp in tool_uses(sys.argv[1], sub=False)
        if name == "Skill" and str(inp.get("skill", "")).rsplit(":", 1)[-1] == "topwit"]
print("FAIL: topwit skill invoked on a plain implementation ask" if hits
      else "PASS: topwit skill not invoked")
sys.exit(1 if hits else 0)
PY
