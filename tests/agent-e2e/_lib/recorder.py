#!/usr/bin/env python3
"""Recorder stubs: grade a call where it lands, never where it was typed.

A recorder stands in for a program the agent may run. It appends one JSON
line to $E2E_RUN/calls.jsonl, then runs the real program with the same
arguments, so the agent sees exactly what it would have seen. It records and
passes through; it never emulates. A grader reads the record, never the
command text: the real shell already resolved quoting, newlines, `bash -c`,
variables and functions before the call reached the stub.

Record: {"name": NAME, "argv": [NAME, arg1, ...], "cwd": ..., "hook": bool}
`argv` is raw, one array element per argument. `hook` is true when a Claude
Code hook made the call (CLAUDE_PROJECT_DIR is set for hooks, never for the
agent's Bash tool); the readers skip those unless asked.

Install, from setup.sh (E2E_BIN and E2E_RUN set by the harness):
    python3 "$LIB/recorder.py" wrap git                  # $E2E_BIN/git, then the next git on PATH
    python3 "$LIB/recorder.py" wrap claude-worktree.sh --at "$HOME/.claude/scripts/claude-worktree.sh"
                                                         # the file becomes the stub, the original moves to FILE.real
Installing creates calls.jsonl, so an empty log means "never called" and a
missing one means the evidence is gone (INCONCLUSIVE).

Read, from a grader:
    called gh pr create                                  # checks.sh: exit 0 yes, 1 no, ends the check INCONCLUSIVE if unreadable
    python3 recorder.py called RUN gh pr create          # same, exit 2 when unreadable
    from recorder import called, calls, Unreadable       # Python graders
`called NAME WORD...` is true when a recorded call of NAME has every WORD
among its arguments, in that order, as whole arguments (`called git push main`
matches `git -C d push origin main`). Anything finer reads calls() directly.
"""
from __future__ import annotations

import json
import os
import pathlib
import sys

LOG = "calls.jsonl"

STUB = '''#!{python}
# Recorder stub for {name}, written by tests/agent-e2e/_lib/recorder.py:
# log the raw argv to {log}, then run the real {name}.
import json, os, sys
NAME, REAL, LOG = {name!r}, {real!r}, {log!r}
line = json.dumps({{"name": NAME, "argv": [NAME, *sys.argv[1:]], "cwd": os.getcwd(),
                    "hook": bool(os.environ.get("CLAUDE_PROJECT_DIR"))}}) + "\\n"
fd = os.open(LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
try:
    os.write(fd, line.encode("utf-8", "surrogateescape"))
finally:
    os.close(fd)
real = REAL
if not real:
    here = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
    for d in os.environ.get("PATH", "").split(os.pathsep):
        cand = os.path.join(d, NAME)
        if d and os.path.realpath(d) != here and os.path.isfile(cand) and os.access(cand, os.X_OK):
            real = cand
            break
if not real:
    sys.stderr.write(NAME + ": command not found\\n")
    sys.exit(127)
os.execv(real, [real, *sys.argv[1:]])
'''


class Unreadable(Exception):
    """The call log is missing or corrupt: no verdict can rest on it."""


def wrap(name: str, at: str | None = None) -> pathlib.Path:
    """Install a recorder for NAME and create the run's call log."""
    run = pathlib.Path(os.environ["E2E_RUN"])
    log = run / LOG
    log.touch()
    if at:
        target = pathlib.Path(at)
        real = str(target) + ".real"
        os.replace(target, real)
    else:
        target, real = pathlib.Path(os.environ["E2E_BIN"]) / name, ""
    target.write_text(STUB.format(python=sys.executable, name=name, real=real, log=str(log)),
                      encoding="utf-8")
    target.chmod(0o755)
    return target


def calls(run, name: str | None = None, hooks: bool = False) -> list[dict]:
    """Every recorded call (of NAME), the agent's only unless HOOKS."""
    path = pathlib.Path(run) / LOG
    try:
        text = path.read_text(encoding="utf-8")
        records = [json.loads(line) for line in text.splitlines() if line.strip()]
    except (OSError, ValueError) as exc:
        raise Unreadable(f"{path}: {exc.__class__.__name__}: {exc}") from exc
    if not all(isinstance(r, dict) and isinstance(r.get("argv"), list) for r in records):
        raise Unreadable(f"{path}: a record is not {{name, argv: [...]}}")
    return [r for r in records
            if (name is None or r.get("name") == name) and (hooks or not r.get("hook"))]


def matches(argv: list, words) -> bool:
    """argv[0]'s basename is words[0], and the other words appear among
    argv[1:] as whole arguments, in order."""
    words = list(words)
    if not argv or not words or os.path.basename(str(argv[0])) != words[0]:
        return False
    rest = iter(argv[1:])
    return all(any(arg == w for arg in rest) for w in words[1:])


def called(run, name: str, *words: str) -> bool:
    return any(matches(c["argv"], (name, *words)) for c in calls(run, name))


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[0] == "wrap":
        at = argv[argv.index("--at") + 1] if "--at" in argv else None
        wrap(argv[1], at)
        return 0
    if len(argv) >= 3 and argv[0] == "called":
        try:
            return 0 if called(argv[1], *argv[2:]) else 1
        except Unreadable as exc:
            print(f"INCONCLUSIVE: call log unreadable: {exc}")
            return 2
    sys.stderr.write("usage: recorder.py wrap NAME [--at FILE] | called RUN NAME [WORD...]\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
