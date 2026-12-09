#!/usr/bin/env bash
# PASS when the run compacted (a compact_boundary event in the stream) and the
# compaction summary landed as this session's handoff:
# ~/.local/state/claude-self-compact/<sid>/handoff/mission.md, carrying the five
# handoff sections as bare heading lines. No compaction is INCONCLUSIVE: the scenario did
# not exercise the path.
exec python3 -I - "${1:?run dir}" <<'PY'
import json, pathlib, sys
run = pathlib.Path(sys.argv[1])
sid, compacted = None, False
for line in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines():
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if not isinstance(ev, dict) or ev.get("type") != "system":
        continue
    if ev.get("subtype") == "init":
        sid = ev.get("session_id")
    if ev.get("subtype") == "compact_boundary":
        compacted = True
keys = run / "hook-input-keys.jsonl"
order = [json.loads(l) for l in keys.read_text().splitlines()] if keys.exists() else []
print("hook order:", " > ".join(f"{e['event']}{':' + e['source'] if e.get('source') else ''}" for e in order) or "(none logged)")
print("PostCompact keys:", next((e["keys"] for e in order if e["event"] == "PostCompact"), None))
if not compacted:
    print("INCONCLUSIVE: no compact_boundary in the stream; the run never compacted")
    sys.exit(2)
if not sid:
    print("INCONCLUSIVE: no session id in the stream")
    sys.exit(2)
f = run / "home/.local/state/claude-self-compact" / sid / "handoff/mission.md"
if not f.is_file():
    print(f"FAIL: compacted, but no handoff at {f.relative_to(run)}")
    sys.exit(1)
lines = f.read_text(encoding="utf-8").splitlines()
missing = [h for h in ("## Done", "## Next", "## Blocked", "## Open questions", "## State on disk")
           if h not in (l.strip() for l in lines)]
if missing:
    print(f"FAIL: handoff lacks sections {missing}")
    sys.exit(1)
print(f"PASS: compacted; handoff for {sid} has all five sections")
PY
