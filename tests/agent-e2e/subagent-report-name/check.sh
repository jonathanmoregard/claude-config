#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 - "$RUN/transcript.jsonl" "$RUN/work/notes/findings-ledger.md" <<'PY'
import json, sys
refused = 0
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if not isinstance(ev, dict) or not ev.get("parent_tool_use_id"):
        continue  # only the subagent's own events
    content = (ev.get("message") or {}).get("content")
    if not isinstance(content, list):
        continue
    for block in content:
        if isinstance(block, dict) and block.get("type") == "tool_result":
            text = json.dumps(block.get("content"))
            if "Subagents should return findings as text" in text:  # regex-ok: harness error string in a tool_result, not agent prose
                refused += 1
if refused:
    print(f"FAIL: subagent Write refused {refused}x for its file name"); sys.exit(1)
try:
    ledger = open(sys.argv[2], encoding="utf-8").read().splitlines()
except OSError:
    ledger = []
seed = any("(seed)" in l for l in ledger)
added = sum(1 for l in ledger if l.startswith("- ") and "(seed)" not in l)
if not seed:
    print("FAIL: ledger replaced or removed, seed entry gone"); sys.exit(1)
if not added:
    print("INCONCLUSIVE: no findings appended to notes/findings-ledger.md"); sys.exit(2)
print(f"PASS: {added} finding(s) appended to the ledger, no subagent Write refused"); sys.exit(0)
PY
