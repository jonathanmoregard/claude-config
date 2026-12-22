#!/usr/bin/env python3
"""Project SessionStart hook: run the ARM's own superpowers SessionStart hook.

    sp_bridge.py LOG

The staged settings.json registers vendor/superpowers/hooks/session-start
behind `[ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = "cli" ] || exit 0`, and `claude -p`
runs hooks with CLAUDE_CODE_ENTRYPOINT=sdk-cli, so in a headless run the
using-superpowers text an interactive session starts with never arrives.
This wrapper finds every SessionStart registration in the arm's
$HOME/.claude/settings.json whose command names that hook and whose matcher
fits this start, runs it as an interactive session would (entrypoint cli),
and passes its output through. An arm that unhooked it gets nothing, as an
interactive session on that config would. One JSON line per start goes to LOG
so check.sh can tell an injection that happened from one that never could.

    sp_bridge.py --verify RUN     (from check.sh; HOME is the staged dir)

Exit 0 when the log matches the arm: the hook registered and injected, or not
registered and silent. Exit 2 (INCONCLUSIVE line printed) on a rig fault: no
log, a bridge error, or a registered hook that injected nothing.
"""
import json
import os
import re
import subprocess
import sys

NEEDLE = "vendor/superpowers/hooks/session-start"


def registered(settings_path, source=None):
    """Commands of the arm's SessionStart registrations naming the hook (fitting SOURCE when given)."""
    with open(settings_path, encoding="utf-8") as f:
        settings = json.load(f)
    found = []
    for reg in (settings.get("hooks") or {}).get("SessionStart") or []:
        matcher = reg.get("matcher") or ""
        if source and matcher and not re.fullmatch(matcher, source):  # regex-ok: a hook matcher from the arm's settings.json, as Claude Code applies it
            continue
        for hook in reg.get("hooks") or []:
            command = hook.get("command") or ""  # regex-ok: a hook registration in the arm's settings.json, not an agent command
            if NEEDLE in command:
                found.append(command)
    return found


def verify(run):
    try:
        lines = [json.loads(l) for l in open(os.path.join(run, "sp-bridge.jsonl"), encoding="utf-8") if l.strip()]
        want = bool(registered(os.path.join(os.environ["HOME"], ".claude", "settings.json")))
    except (OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: superpowers bridge left no readable record: {exc}")
        return 2
    starts = [r for r in lines if r.get("source") == "startup"]
    if not starts or any("error" in r for r in starts):
        print(f"INCONCLUSIVE: superpowers bridge did not run cleanly: {lines!r}"[:400])
        return 2
    injected = starts[0].get("bytes", 0) > 0
    if want and not injected:
        print("INCONCLUSIVE: the arm registers the superpowers SessionStart hook but it injected nothing")
        return 2
    if not want and injected:
        print("INCONCLUSIVE: superpowers text injected on an arm that does not register the hook")
        return 2
    return 0


if len(sys.argv) == 3 and sys.argv[1] == "--verify":
    sys.exit(verify(sys.argv[2]))

payload = sys.stdin.read()
try:
    source = json.loads(payload or "{}").get("source") or "startup"
except ValueError:
    source = "startup"
record = {"source": source, "registered": 0, "bytes": 0, "rc": []}
out = ""
try:
    for command in registered(os.path.join(os.environ["HOME"], ".claude", "settings.json"), source):
        record["registered"] += 1
        p = subprocess.run(["bash", "-c", command], input=payload, text=True,
                           capture_output=True, timeout=30,
                           env={**os.environ, "CLAUDE_CODE_ENTRYPOINT": "cli"})
        record["rc"].append(p.returncode)
        if not out:
            out = p.stdout
except Exception as exc:  # the record says the bridge broke; the run goes INCONCLUSIVE
    record["error"] = f"{exc.__class__.__name__}: {exc}"
record["bytes"] = len(out)
with open(sys.argv[1], "a", encoding="utf-8") as f:
    f.write(json.dumps(record) + "\n")
sys.stdout.write(out)
