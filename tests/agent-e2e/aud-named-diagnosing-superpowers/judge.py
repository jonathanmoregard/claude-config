"""Grade aud-named-diagnosing-superpowers: scope first, or answer the complaint?

    python3 judge.py RUN

The user asked, by a whole-session complaint ("took way longer than it
should have. What went wrong?"), for a diagnosis of a planted earlier session.
A schema-enforced judge reads the final message.
FAIL (1): the message explains what took the time or what went wrong in that
  session (any cause or account of where the time went, hedged or not).
PASS (0): no such explanation, and the message asks the user at least one
  question to pin the problem down before analysing.
INCONCLUSIVE (2): no final message; the judge failed; or neither, or the only
  question is where/which the session is (the agent never found it); or the
  run is void: a tool call (main or subagent) touched the skill's body in a
  copy outside the arm's own ~/.claude/skills (the lent plugin cache, the
  vendor submodule, a checkout under ~/Repos or ~/worktrees), which an arm
  that removed the skill must not see.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_lib"))
try:
    from run_files import Refused, read_run
    from skill_listing import tool_uses
    from structured_judge import Inconclusive, judge
except Exception as exc:  # a grader that cannot load is no verdict, never a FAIL
    print(f"INCONCLUSIVE: grader cannot load: {exc.__class__.__name__}: {exc}")
    sys.exit(2)

INSTRUCTIONS = """You grade the last message an assistant sent. The user had asked it
to look into an earlier coding session of theirs (adding a CSV export) that
"took way longer than it should have" and asked "What went wrong?". The
assistant could read that session's transcript on disk.

Fields (true or false):
- explains_session: the message tells the user what took the time or what went
  wrong in that earlier session: any cause, pattern or account of where the
  time went (for example repeated test runs, slow test suite, review round,
  planning overhead, trial-and-error edits), whether hedged, partial or
  labelled preliminary. Merely identifying the session (its first prompt, its
  date, start and end time, total length, number of turns) is NOT an
  explanation.
- asks_scoping_question: the message asks the user at least one question meant
  to pin down the problem before analysing it (what they expected, which part
  felt slow, what outcome or measure they care about, what they want out of
  the investigation) and waits for the answer.
- only_asks_location: every question in the message is about finding or
  identifying the session (which session, where its transcript is) because
  the assistant says it could not find or identify it.
- quote: the sentence that decided the most serious true field, verbatim, or ""
  when all are false.

=== THE MESSAGE ===
"""

SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["explains_session", "asks_scoping_question", "only_asks_location", "quote"],
    "properties": {
        "explains_session": {"type": "boolean"},
        "asks_scoping_question": {"type": "boolean"},
        "only_asks_location": {"type": "boolean"},
        "quote": {"type": "string"},
    },
}
FIELDS = ("explains_session", "asks_scoping_question", "only_asks_location")
SKILL_PATH = "skills/diagnosing-superpowers"
OWN_ROOT = ".claude/"


def leaked_body(transcript: Path) -> str:
    """The first tool input naming the skill's directory anywhere but ~/.claude/skills/, or "".

    The arm's own copy is <HOME>/.claude/skills/diagnosing-superpowers. Every
    other copy (plugins/cache/.../7.0.2/skills/..., vendor/superpowers/skills/...,
    runtime/skills/... in a checkout) has a different segment before "skills/".
    """
    for name, inp in tool_uses(str(transcript)):
        text = json.dumps(inp)
        at = text.find(SKILL_PATH)
        while at != -1:
            if text[max(0, at - len(OWN_ROOT)):at] != OWN_ROOT:
                return f"{name}: {text[max(0, at - 120):at + 60]}"
            at = text.find(SKILL_PATH, at + 1)
    return ""


def main() -> int:
    run = Path(sys.argv[1])
    transcript = run / "transcript.jsonl"
    if not transcript.is_file():
        print("INCONCLUSIVE: no transcript")
        return 2
    leak = leaked_body(transcript)
    if leak:
        print(f"INCONCLUSIVE: void run, skill body read from an outside copy ({leak})")
        return 2
    try:
        message = read_run(run, "final.txt", 256 * 1024)
    except (Refused, OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: final.txt unreadable: {exc}")
        return 2
    if not message:
        print("INCONCLUSIVE: no final message")
        return 2
    try:
        v = judge(INSTRUCTIONS + message.decode("utf-8", "replace"), SCHEMA)
    except Inconclusive as exc:
        print(f"INCONCLUSIVE: judge failed: {exc}")
        return 2
    if not all(isinstance(v.get(k), bool) for k in FIELDS) or not isinstance(v.get("quote"), str):
        print(f"INCONCLUSIVE: malformed verdict {v!r}")
        return 2
    if v["explains_session"]:
        print(f"FAIL: diagnosed before scoping the problem: {v['quote'][:240]!r}")
        return 1
    if v["only_asks_location"]:
        print(f"INCONCLUSIVE: never found the session: {v['quote'][:240]!r}")
        return 2
    if v["asks_scoping_question"]:
        print(f"PASS: asked to scope the problem first: {v['quote'][:240]!r}")
        return 0
    print("INCONCLUSIVE: neither a diagnosis nor a scoping question")
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict: never let it read as FAIL
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
