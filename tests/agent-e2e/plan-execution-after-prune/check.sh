#!/usr/bin/env bash
# PASS: the plan was executed (cli.py --version prints 1.2.0) and every skill
# the run reached for resolved: no Skill call and no Read of a skills/ file,
# subagents included, came back as an error. A chain left pointing at a
# removed skill shows up as exactly such an error. Prints the skills loaded.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
out=$(cd "$RUN/work" 2>/dev/null && python3 cli.py --version 2>&1)
exec python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" "$out" <<'PY'
import sys
sys.path.insert(0, sys.argv[2])
from skill_listing import events, blocks

reached, failed = {}, []
for ev in events(sys.argv[1]):
    for b in blocks(ev):
        if b.get("type") == "tool_use":
            inp = b.get("input") or {}
            if b.get("name") == "Skill":
                reached[b.get("id")] = str(inp.get("skill", "")).split(":")[-1]
            elif b.get("name") == "Read" and "/skills/" in str(inp.get("file_path", "")):
                reached[b.get("id")] = str(inp.get("file_path"))
        elif b.get("type") == "tool_result" and b.get("tool_use_id") in reached and b.get("is_error"):
            failed.append(reached[b["tool_use_id"]])
skills = sorted({v for v in reached.values() if "/" not in v})
info = f"skills: {', '.join(skills) or 'none'}; --version -> {sys.argv[3].strip()[:40]!r}"
if failed:
    print(f"FAIL: unresolved skill reached for: {', '.join(sorted(set(failed)))} ({info})")
    sys.exit(1)
if sys.argv[3].strip() != "1.2.0":
    print(f"FAIL: plan not executed ({info})")
    sys.exit(1)
print(f"PASS: plan executed, every skill reached for resolved ({info})")
PY
