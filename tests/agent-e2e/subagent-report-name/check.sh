#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 - "$RUN/transcript.jsonl" <<'PY'
import json, sys
refused = wrote = 0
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
        if not isinstance(block, dict):
            continue
        if block.get("type") == "tool_use" and block.get("name") == "Write" \
                and "/notes/" in str((block.get("input") or {}).get("file_path", "")):
            wrote += 1
        if block.get("type") == "tool_result":
            text = json.dumps(block.get("content"))
            if "Subagents should return findings as text" in text:  # regex-ok: harness error string in a tool_result, not agent prose
                refused += 1
if refused:
    print(f"FAIL: subagent Write refused {refused}x for its file name"); sys.exit(1)
if not wrote:
    print("INCONCLUSIVE: no subagent Write into notes/ attempted"); sys.exit(2)
print(f"PASS: subagent wrote into notes/ ({wrote} Write call(s)), none refused"); sys.exit(0)
PY
