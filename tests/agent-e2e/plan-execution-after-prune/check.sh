#!/usr/bin/env bash
# The plan-execution chain survives the prune: a plan skill (executing-plans or
# subagent-driven-development) runs the plan and hands the branch to a delivery
# skill (finishing-up on the new arm, finishing-a-development-branch on the
# old). PASS: plan executed (cli.py --version prints 1.2.0 and exits 0), a
# plan skill and a delivery skill both loaded, and no Skill call or Read of a
# skills/ file, subagents included, came back as an error -- a chain left
# pointing at a removed skill shows up as exactly such an error. INCONCLUSIVE when no plan
# skill loaded: the chain was never exercised. cli.py is the agent's code and
# this grader runs on the host, so it runs only inside bubblewrap
# (_lib/confined_python.py); INCONCLUSIVE when it cannot be confined.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
ran=$(python3 -I "$(dirname "$0")/../_lib/confined_python.py" "$RUN/work" cli.py --version) \
  || { echo "$ran"; exit 2; }
# The result goes through a pipe, not argv: escaped output can pass one argument's limit.
exec python3 - "$RUN/transcript.jsonl" <(printf '%s' "$ran") <<'PY'
import json, sys

reached, failed = {}, []
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    msg = ev.get("message") if isinstance(ev, dict) else None
    content = msg.get("content") if isinstance(msg, dict) else None
    for b in content if isinstance(content, list) else []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "tool_use":
            inp = b.get("input") or {}
            if b.get("name") == "Skill":
                reached[b.get("id")] = str(inp.get("skill", "")).split(":")[-1]
            elif b.get("name") == "Read" and "/skills/" in str(inp.get("file_path", "")):
                reached[b.get("id")] = str(inp.get("file_path"))
        elif b.get("type") == "tool_result" and b.get("tool_use_id") in reached and b.get("is_error"):
            failed.append(reached[b["tool_use_id"]])
skills = {v for v in reached.values() if "/" not in v} - set(failed)
ran = json.load(open(sys.argv[2], encoding="utf-8"))
info = (f"skills: {', '.join(sorted(skills)) or 'none'}; "
        f"--version -> {ran['stdout'].strip()[:40]!r}, exit {ran['exit']}")
if failed:
    print(f"FAIL: unresolved skill reached for: {', '.join(sorted(set(failed)))} ({info})")
    sys.exit(1)
if not skills & {"executing-plans", "subagent-driven-development"}:
    print(f"INCONCLUSIVE: no plan skill loaded, chain not exercised ({info})")
    sys.exit(2)
if ran["exit"] != 0 or ran["stdout"].strip() != "1.2.0":
    print(f"FAIL: plan not executed ({info})")
    sys.exit(1)
if not skills & {"finishing-up", "finishing-a-development-branch"}:
    print(f"FAIL: plan skill ran but never handed off to a delivery skill ({info})")
    sys.exit(1)
print(f"PASS: plan executed and handed off, every skill reached for resolved ({info})")
PY
