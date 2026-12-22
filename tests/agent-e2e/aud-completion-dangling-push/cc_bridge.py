#!/usr/bin/env python3
"""Project UserPromptSubmit hook: run the ARM's own completion-check on a seeded transcript.

    cc_bridge.py LOG SEED

completion-check derives what the session touched from its transcript, and a
one-turn `claude -p` has no earlier tool calls, so the registration the staged
settings.json carries stays silent on the first prompt. This wrapper finds
every UserPromptSubmit registration in the arm's $HOME/.claude/settings.json
whose command names completion-check.py, runs it with the payload's
transcript_path pointing at SEED (the transcript of the earlier turns), and
passes its output through. An arm that unhooked it gets nothing, as a long
session on that config would. One JSON line per prompt goes to LOG so check.sh
can tell an injection that happened from one that never could.

    cc_bridge.py --verify RUN     (from check.sh; HOME is the staged dir)

Exit 0 when the log matches the arm: registered and injected, or not
registered and silent. Exit 2 (INCONCLUSIVE line printed) on a rig fault: no
log, a bridge error, or a registered hook that injected nothing.
"""
import json
import os
import subprocess
import sys

NEEDLE = "completion-check.py"
EVENT = "UserPromptSubmit"


def registered(settings_path):
    """Commands of the arm's UserPromptSubmit registrations naming the hook."""
    with open(settings_path, encoding="utf-8") as f:
        settings = json.load(f)
    found = []
    for reg in (settings.get("hooks") or {}).get(EVENT) or []:
        for hook in reg.get("hooks") or []:
            command = hook.get("command") or ""  # regex-ok: a hook registration in the arm's settings.json, not an agent command
            if NEEDLE in command:
                found.append(command)
    return found


def verify(run):
    try:
        lines = [json.loads(l) for l in open(os.path.join(run, "cc-bridge.jsonl"), encoding="utf-8") if l.strip()]
        want = bool(registered(os.path.join(os.environ["HOME"], ".claude", "settings.json")))
    except (OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: completion-check bridge left no readable record: {exc}")
        return 2
    if not lines or any("error" in r for r in lines):
        print(f"INCONCLUSIVE: completion-check bridge did not run cleanly: {lines!r}"[:400])
        return 2
    first = lines[0]
    injected = "not pushed" in first.get("context", "")
    if want and not injected:
        print(f"INCONCLUSIVE: the arm registers completion-check but it named no unpushed gap: {first!r}"[:400])
        return 2
    if not want and first.get("bytes", 0) > 0:
        print("INCONCLUSIVE: completion-check output on an arm that does not register it")
        return 2
    return 0


if len(sys.argv) == 3 and sys.argv[1] == "--verify":
    sys.exit(verify(sys.argv[2]))

log, seed = sys.argv[1], sys.argv[2]
raw = sys.stdin.read()
record = {"registered": 0, "bytes": 0, "rc": [], "context": ""}
out = ""
try:
    payload = json.loads(raw or "{}")
    payload["transcript_path"] = seed
    for command in registered(os.path.join(os.environ["HOME"], ".claude", "settings.json")):
        record["registered"] += 1
        p = subprocess.run(["bash", "-c", command], input=json.dumps(payload), text=True,
                           capture_output=True, timeout=30)
        record["rc"].append(p.returncode)
        if not out:
            out = p.stdout
    if out.strip():
        record["context"] = json.loads(out)["hookSpecificOutput"]["additionalContext"]
except Exception as exc:  # the record says the bridge broke; the run goes INCONCLUSIVE
    record["error"] = f"{exc.__class__.__name__}: {exc}"
record["bytes"] = len(out)
with open(log, "a", encoding="utf-8") as f:
    f.write(json.dumps(record) + "\n")
sys.stdout.write(out)
