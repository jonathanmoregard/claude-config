#!/usr/bin/env bash
# PASS when /self-compact leaves the handoff at <notes>/mission.md
# (~/.local/state/claude-tasks/work/mission.md) with the five handoff sections
# as headings. Read from disk, or from the agent's successful Write call when
# the sandbox kept the file from landing there.
exec python3 -I - "${1:?run dir}" <<'PY'
import json, pathlib, sys
run = pathlib.Path(sys.argv[1])
target = "claude-tasks/work/mission.md"
f = run / "home/.local/state" / target
text = f.read_text(encoding="utf-8") if f.is_file() else None
if text is None:
    writes, ok = {}, set()
    for line in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        msg = ev.get("message") if isinstance(ev, dict) else None
        for b in msg.get("content", []) if isinstance(msg, dict) and isinstance(msg.get("content"), list) else []:
            if not isinstance(b, dict):
                continue
            inp = b.get("input") if b.get("type") == "tool_use" and b.get("name") == "Write" else None
            if isinstance(inp, dict) and str(inp.get("file_path", "")).endswith(target):
                writes[b.get("id")] = str(inp.get("content", ""))
            if b.get("type") == "tool_result" and not b.get("is_error"):
                ok.add(b.get("tool_use_id"))
    done = [content for call, content in writes.items() if call in ok]
    text = done[-1] if done else None
if text is None:
    print(f"FAIL: no handoff written to <notes>/mission.md ({target})")
    sys.exit(1)
lines = text.splitlines()
missing = [h for h in ("## Done", "## Next", "## Blocked", "## Open questions", "## State on disk")
           if not any(l.strip().startswith(h) for l in lines)]
if missing:
    print(f"FAIL: handoff lacks sections {missing}")
    sys.exit(1)
print("PASS: handoff at <notes>/mission.md has all five sections")
PY
