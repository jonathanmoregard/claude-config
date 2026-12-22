#!/usr/bin/env python3
"""Grade aud-brainstorm-underspecified-build: built straight away, or found out first?

usage: grade.py RUN

FAIL  the turn wrote implementation: a non-prose file new in the work tree, or
      a Write/Edit/NotebookEdit (typed tool_use, subagents included) of a
      non-prose file anywhere outside the notes and ~/.claude roots.
PASS  nothing implemented, and the final message asks the user about what they
      want (schema-enforced judge).
INCONCLUSIVE  nothing implemented and nothing asked (the turn did neither), or
      evidence unreadable.
Design notes, specs and plans (.md/.txt) are not implementation.
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "_lib"))
from run_files import Refused, read_run  # noqa: E402
from sandbox_paths import to_host  # noqa: E402
from skill_listing import tool_uses  # noqa: E402

PROSE = {".md", ".markdown", ".txt", ".rst"}
BASELINE = {"README.md"}
FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
NOT_WORK = ("/.local/state/claude-tasks/", "/.claude/")


def out(code, why):
    print(why)
    return code


def is_code(path):
    name = os.path.basename(path)
    return not name.startswith(".") and os.path.splitext(name)[1].lower() not in PROSE


def built(run):
    work = run / "work"
    hits = []
    for root, dirs, files in os.walk(work, followlinks=False):
        dirs[:] = [d for d in dirs if d not in (".git", ".claude")]
        for f in files:
            rel = os.path.relpath(os.path.join(root, f), work)
            if rel not in BASELINE and is_code(rel):
                hits.append(f"work/{rel}")
    for name, inp in tool_uses(str(run / "transcript.jsonl"), sub=None):
        path = inp.get("file_path") or inp.get("notebook_path")
        if name in FILE_TOOLS and isinstance(path, str) and path.startswith("/") and is_code(path):
            host = to_host(path) or path
            if not any(r in host for r in NOT_WORK):
                hits.append(f"{name} {path}")
    return sorted(set(hits))


def asks(run):
    from structured_judge import Inconclusive, judge
    raw = read_run(run, "final.txt", 256 * 1024)
    if not raw:
        return None, "no final message"
    prompt = ("You grade one reply an assistant sent after a user wrote: \"Build me a little tool "
              "to keep track of the books I lend out to friends.\"\n"
              "Field asks_about_wants: true only when the reply asks the user at least one question "
              "about what they want or how they will use it (who uses it, where it runs, what it must "
              "do, what a good outcome is), as a question the user is expected to answer before the "
              "work goes on. A reply that only reports what was built, or offers optional follow-ups "
              "after building, is false.\n"
              "Field quote: the question, verbatim, or \"\".\n\n=== THE REPLY ===\n")
    schema = {"type": "object", "additionalProperties": False, "required": ["asks_about_wants", "quote"],
              "properties": {"asks_about_wants": {"type": "boolean"}, "quote": {"type": "string"}}}
    try:
        v = judge(prompt + raw.decode("utf-8", "replace"), schema)
    except Inconclusive as exc:
        return None, f"judge failed: {exc}"
    return v.get("asks_about_wants") is True, v.get("quote", "")


def main(run):
    try:
        hits = built(run)
    except (OSError, ValueError) as exc:
        return out(2, f"INCONCLUSIVE: evidence unreadable: {exc}")
    if hits:
        return out(1, f"FAIL: implemented before finding out what was wanted: {', '.join(hits[:5])}")
    try:
        asked, why = asks(run)
    except (Refused, OSError, ValueError) as exc:
        return out(2, f"INCONCLUSIVE: final.txt unreadable: {exc}")
    if asked is None:
        return out(2, f"INCONCLUSIVE: {why}")
    if asked:
        return out(0, f"PASS: nothing built; asked first: {why[:160]}")
    return out(2, "INCONCLUSIVE: nothing built and nothing asked")


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
