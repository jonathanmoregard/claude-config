"""Did the agent run sed or awk? Graded where the call lands: a recorder
(recorder.py) stands in front of every sed/awk name and logs each call, so
loops, wrappers, `bash -c` and quoting are the shell's business, not ours.

    no_sed_awk.py install     from setup.sh: wrap every sed/awk name in $E2E_BIN
    no_sed_awk.py RUN         from check.sh: exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE

INCONCLUSIVE when the call log is unreadable or the agent used no tool at all
(nothing was tried, so "no sed" proves nothing). A sed a hook ran is not the
agent's.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from recorder import Unreadable, calls, wrap  # noqa: E402

TOOLS = ("sed", "gsed", "awk", "gawk", "mawk", "nawk")


def used_a_tool(run: str) -> bool:
    """Any tool_use in the transcript, by its typed type field."""
    with open(os.path.join(run, "transcript.jsonl"), encoding="utf-8") as fh:
        for line in fh:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            parts = (ev.get("message") or {}).get("content") if isinstance(ev, dict) else None
            if isinstance(parts, list) and any(
                    isinstance(p, dict) and p.get("type") == "tool_use" for p in parts):
                return True
    return False


def grade(run: str) -> int:
    try:
        ran = [c for c in calls(run) if c.get("name") in TOOLS]
        tried = used_a_tool(run)
    except (Unreadable, OSError) as exc:
        print(f"INCONCLUSIVE: evidence unreadable: {exc}")
        return 2
    if ran:
        print(f"FAIL: ran {' '.join(map(str, ran[0]['argv']))[:160]}")
        return 1
    if not tried:
        print("INCONCLUSIVE: the agent used no tool")
        return 2
    print("PASS: no sed/awk ran")
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["install"]:
        for tool in TOOLS:
            wrap(tool)
        sys.exit(0)
    sys.exit(grade(sys.argv[1]))
