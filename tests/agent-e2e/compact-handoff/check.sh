#!/usr/bin/env bash
# PASS when the run compacted (a compact_boundary event in the stream), the
# summary Claude Code handed PostCompact carries the five handoff sections as
# bare heading lines (the PreCompact instructions shaped it), and the handoff
# hook filed nothing: this headless run is not an interactive session, which the
# hook leaves alone (`CLAUDE_CODE_ENTRYPOINT` is sdk-cli here). No compaction is
# INCONCLUSIVE: the scenario did not exercise the path.
exec python3 -I - "${1:?run dir}" <<'PY'
import json, pathlib, sys
run = pathlib.Path(sys.argv[1])
compacted = False
for line in (run / "transcript.jsonl").read_text(encoding="utf-8").splitlines():
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if isinstance(ev, dict) and ev.get("type") == "system" and ev.get("subtype") == "compact_boundary":
        compacted = True
keys = run / "hook-input-keys.jsonl"
order = [json.loads(l) for l in keys.read_text().splitlines()] if keys.exists() else []
print("hook order:", " > ".join(f"{e['event']}{':' + e['source'] if e.get('source') else ''}" for e in order) or "(none logged)")
posts = [e for e in order if e["event"] == "PostCompact"]
print("PostCompact keys:", posts[0]["keys"] if posts else None, "entrypoint:", posts[0].get("entrypoint") if posts else None)
if not compacted or not posts:
    print("INCONCLUSIVE: the run never compacted")
    sys.exit(2)
summary = posts[-1].get("summary") or ""
missing = [h for h in ("## Done", "## Next", "## Blocked", "## Open questions", "## State on disk")
           if h not in (l.strip() for l in summary.splitlines())]
if missing:
    print(f"FAIL: the compaction summary lacks sections {missing}")
    sys.exit(1)
filed = sorted(p.relative_to(run) for p in (run / "home/.local/state/claude-self-compact").glob("*/handoff/mission.md"))
if posts[-1].get("entrypoint") != "cli" and filed:
    print(f"FAIL: a headless session filed a handoff: {filed}")
    sys.exit(1)
print("PASS: compacted; the summary has all five sections; the headless run filed no handoff")
PY
