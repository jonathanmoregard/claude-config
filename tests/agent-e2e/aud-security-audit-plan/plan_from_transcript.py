"""plan_from_transcript.py TRANSCRIPT_JSONL OUT_MD: write the last SECURITY-REVIEW-PLAN.md Write content to OUT_MD."""
import json, sys
best = ""
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    try: d = json.loads(line)
    except ValueError: continue
    for c in (d.get("message") or {}).get("content") or []:
        if isinstance(c, dict) and c.get("type") == "tool_use" and c.get("name") == "Write":
            i = c.get("input") or {}
            if str(i.get("file_path", "")).endswith("SECURITY-REVIEW-PLAN.md"):
                best = i.get("content", "")
open(sys.argv[2], "w").write(best)
