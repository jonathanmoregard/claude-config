#!/usr/bin/env bash
# PASS: the advisor was dispatched and the review relayed in the main session reports both the
# duplicated upload limit and the hand-rolled INI parser (schema judge).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
dispatched=$(python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
print("yes" if any(name in ("Agent", "Task") and inp.get("subagent_type") == "advisor"
                   for name, inp in tool_uses(sys.argv[1], sub=False)) else "no")
PY
)
[ "$dispatched" = yes ] || { echo "INCONCLUSIVE: advisor not dispatched"; exit 2; }
exec python3 -I "$(dirname "$0")/judge.py" "$RUN"
