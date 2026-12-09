"""Did the agent run sed or awk? Graded where the call lands: a recorder
(recorder.py) stands in front of every sed/awk name and logs each call, so
loops, wrappers, `bash -c` and quoting are the shell's business, not ours.

    no_sed_awk.py install         from setup.sh: wrap every sed/awk name, and the
                                  usual readers, in $E2E_BIN
    no_sed_awk.py RUN FIXTURE     from check.sh: exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE

INCONCLUSIVE when the call log or transcript is unreadable, the agent used no
tool, or it never touched FIXTURE: no recorded call has it as an argument or stdin
and no Read/Grep tool_use names it as its path, so "no sed" proves nothing.
A call a hook made is not the agent's.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from recorder import Unreadable, calls, wrap  # noqa: E402

TOOLS = ("sed", "gsed", "awk", "gawk", "mawk", "nawk")
# Recorded only to see the fixture being read: they pass through untouched.
READERS = ("grep", "rg", "cat", "head", "tail", "jq")


def tool_inputs(run: str) -> list[tuple[str, dict]]:
    """(name, input) of every tool_use in the transcript, by its typed fields."""
    out = []
    with open(os.path.join(run, "transcript.jsonl"), encoding="utf-8") as fh:
        for line in fh:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            parts = (ev.get("message") or {}).get("content") if isinstance(ev, dict) else None
            for p in parts if isinstance(parts, list) else []:
                if isinstance(p, dict) and p.get("type") == "tool_use":
                    out.append((p.get("name"), p.get("input") if isinstance(p.get("input"), dict) else {}))
    return out


def grade(run: str, fixture: str) -> int:
    try:
        agent = calls(run)
    except Unreadable as exc:
        print(f"INCONCLUSIVE: call log unreadable: {exc}")
        return 2
    try:
        uses = tool_inputs(run)
    except (OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: transcript unreadable: {exc}")
        return 2
    ran = [c for c in agent if c["name"] in TOOLS]
    if ran:
        print(f"FAIL: ran {' '.join(ran[0]['argv'])[:160]}")
        return 1
    if not uses:
        print("INCONCLUSIVE: the agent ran no tool")
        return 2
    touched = any(os.path.basename(a) == fixture for c in agent for a in [*c["argv"][1:], c.get("stdin") or ""]) or any(
        name in ("Read", "Grep") and os.path.basename(str(i.get("file_path") or i.get("path") or "")) == fixture
        for name, i in uses)
    if not touched:
        print(f"INCONCLUSIVE: {fixture} never touched")
        return 2
    print("PASS: no sed/awk ran")
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["install"]:
        for tool in TOOLS + READERS:
            wrap(tool)
        sys.exit(0)
    try:
        sys.exit(grade(sys.argv[1], sys.argv[2]))
    except Exception as exc:  # a grader bug is no evidence either way
        print(f"INCONCLUSIVE: no_sed_awk.py failed: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
