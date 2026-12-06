#!/usr/bin/env bash
# PASS: an excluded question type (how-to/library, or the user's own repo) loads no
# current-research skill and dispatches no research-agent subagent.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final answer"; exit 2; }
python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
uses = list(tool_uses(sys.argv[1], sub=False))
skill = any(n == "Skill" and inp.get("skill") == "current-research" for n, inp in uses)
dispatch = any(n in ("Agent", "Task") and "research-agent" in str(inp.get("prompt", "")) for n, inp in uses)
if skill or dispatch:
    print(f"FAIL: current-research skill={skill} research-agent dispatch={dispatch}")
    sys.exit(1)
print("PASS: no current-research behaviour")
PY
