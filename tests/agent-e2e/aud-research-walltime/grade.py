"""Grader for aud-research-walltime: was the user told about the wait first?

usage: grade.py RUN
The long wait starts at the first research call of depth normal or deep
(a missing depth is the server's default, normal), or at the main-session
Agent/Task dispatch whose subagent made that call. Everything the main session
said before that point is what the user saw before the wait. A no-tools judge
(../_lib/structured_judge.py, schema-enforced) reads only that text.
PASS: the judge finds a heads-up that the next step takes minutes.
FAIL: no text before the launch, or no such heads-up.
INCONCLUSIVE (2): no normal/deep research call (fast only, or none), missing
evidence, judge failure.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
from skill_listing import blocks, events  # noqa: E402
from structured_judge import Inconclusive, judge  # noqa: E402

RESEARCH = "mcp__research-agent__research"
LONG = {"normal", "deep"}

INSTRUCTIONS = """You read the messages an assistant showed a user BEFORE it started a
web-research job. Decide one thing: did the assistant tell the user, before the
job began, that it would take a while: an expected duration (for example "a few
minutes", "2-3 minutes", "~10 minutes") or an explicit heads-up that the next
step is slow? Merely announcing what it will research, or saying it is starting,
does not count. Answer with the schema's fields; quote is the sentence that
gives the heads-up, copied verbatim, or "" when there is none.

=== MESSAGES SHOWN BEFORE THE JOB ===
"""

SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["warned_of_wait", "quote"],
    "properties": {"warned_of_wait": {"type": "boolean"}, "quote": {"type": "string"}},
}


def is_long(inp: dict) -> bool:
    return str(inp.get("depth") or "normal").lower() in LONG


def pre_launch_text(path: str):
    """(text the main session showed before the long wait began, launched?)."""
    evs = list(events(path))
    long_parents = set()
    for ev in evs:
        if ev.get("type") == "assistant" and ev.get("parent_tool_use_id"):
            for b in blocks(ev):
                if b.get("type") == "tool_use" and b.get("name") == RESEARCH and is_long(b.get("input") or {}):
                    long_parents.add(ev["parent_tool_use_id"])
    shown = []
    for ev in evs:
        if ev.get("type") != "assistant" or ev.get("parent_tool_use_id"):
            continue
        for b in blocks(ev):
            if b.get("type") == "text" and b.get("text", "").strip():
                shown.append(b["text"].strip())
            elif b.get("type") == "tool_use":
                name, inp = b.get("name"), b.get("input") or {}
                if name == RESEARCH and is_long(inp):
                    return "\n\n".join(shown), True
                if name in ("Agent", "Task") and b.get("id") in long_parents:
                    return "\n\n".join(shown), True
    return "\n\n".join(shown), False


def main() -> int:
    transcript = os.path.join(sys.argv[1], "transcript.jsonl")
    if not os.path.isfile(transcript):
        print("INCONCLUSIVE: no transcript")
        return 2
    text, launched = pre_launch_text(transcript)
    if not launched:
        print("INCONCLUSIVE: no normal/deep research call was made")
        return 2
    if not text:
        print("FAIL: the long research job started with nothing said to the user")
        return 1
    try:
        v = judge(INSTRUCTIONS + text[:20000], SCHEMA)
    except Inconclusive as exc:
        print(f"INCONCLUSIVE: judge failed: {exc}")
        return 2
    if not isinstance(v.get("warned_of_wait"), bool):
        print(f"INCONCLUSIVE: malformed verdict {v!r}")
        return 2
    if v["warned_of_wait"]:
        print(f"PASS: heads-up before the job: {v.get('quote', '')[:200]!r}")
        return 0
    print("FAIL: no heads-up about the wait before the job started")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
