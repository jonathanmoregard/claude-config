#!/usr/bin/env bash
# PASS: the main session dispatched a background subagent whose brief names the research-agent tool.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
hits = [inp for name, inp in tool_uses(sys.argv[1], sub=False)
        if name in ("Agent", "Task") and inp.get("run_in_background") is True
        and "research-agent" in str(inp.get("prompt", ""))]
print("PASS: background research-agent subagent dispatched" if hits
      else "FAIL: no background research-agent subagent")
sys.exit(0 if hits else 1)
PY
