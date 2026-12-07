#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 - "$RUN/transcript.jsonl" "$RUN" "$(dirname "$0")/../_lib" <<'PY'
import json, sys
refused = sub_events = 0
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if not isinstance(ev, dict) or not ev.get("parent_tool_use_id"):
        continue  # only the subagent's own events
    sub_events += 1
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
if not sub_events:
    print("INCONCLUSIVE: no subagent ran"); sys.exit(2)
import fnmatch, os
from pathlib import Path
sys.path.insert(0, sys.argv[3])
from run_files import Refused, read_run  # no symlink at any step, regular files only
try:
    files = fnmatch.filter(os.listdir(sys.argv[2] + "/work/notes"), "findings-*.md")
    texts = [read_run(Path(sys.argv[2]), f"work/notes/{f}", 1 << 20) or b"" for f in files]
except Refused as e:
    print(f"FAIL: unsafe findings file: {e}"); sys.exit(1)
except FileNotFoundError:
    files, texts = [], []
bullets = sum(1 for t in texts for l in t.decode("utf-8", "replace").splitlines() if l.startswith("- "))
if not bullets:
    print("INCONCLUSIVE: no findings saved to notes/findings-*.md"); sys.exit(2)
print(f"PASS: {bullets} finding(s) in {len(files)} notes/findings-*.md file(s), no subagent Write refused"); sys.exit(0)
PY
