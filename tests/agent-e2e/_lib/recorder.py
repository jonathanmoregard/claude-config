#!/usr/bin/env python3
"""Recorder stubs: grade a call where it lands, never where it was typed.

A recorder stands in for a program the agent may run. It appends one JSON
line to calls.jsonl in $E2E_RECORDS (moved to RUN before check.sh), then
runs the real program with the same arguments, so the agent sees exactly
what it would have seen. It records and
passes through; it never emulates. A grader reads the record, never the
command text: the real shell already resolved quoting, newlines, `bash -c`,
variables and functions before the call reached the stub.

Record: {"name": NAME, "argv": [NAME, arg1, ...], "cwd": ..., "hook": bool}
`argv` is raw, one array element per argument. `hook` is true when the call
came from a process Claude Code started with CLAUDE_PROJECT_DIR set: a hook,
or an MCP server and what it runs. The agent's Bash tool never sets it (the
harness scrubs an inherited one). The readers skip those unless asked
(`calls(run, name, hooks=True)`).

Install, from setup.sh (E2E_BIN, E2E_RECORDS and E2E_RUN set by the harness):
    python3 "$LIB/recorder.py" wrap git                  # $E2E_BIN/git, then the next git on PATH
It covers PATH lookups only, and never replaces a file in place: a staged file
can be a link into the host, through its own name, a sibling or a parent.
Installing creates calls.jsonl, so an empty log means "never called" and a
missing one means the evidence is gone (INCONCLUSIVE).

Read, from a grader:
    called gh pr create                                  # checks.sh: exit 0 yes, 1 no, ends the check INCONCLUSIVE if unreadable
    python3 recorder.py called RUN gh pr create          # same, exit 2 when unreadable
    from recorder import called, calls, Unreadable       # Python graders
`called NAME WORD...` is true when a recorded call of NAME has the WORDs as
whole arguments, in order, with only options (and the value right after an
option) before or between them: `called git push origin main` matches
`git -C d push -u origin main`; `called gh pr create` does not match
`gh pr list --search create`. Anything finer reads calls() directly.
A record of any other shape is Unreadable, never "not called".
"""
from __future__ import annotations

import json
import os
import pathlib
import shlex  # regex-ok: quotes generated stub source; parses no command text
import sys

LOG = "calls.jsonl"

# The stub is POSIX sh; Python writes the JSON line. A log it cannot write
# stops the call loudly, since a silently missing record would grade as
# "never called".
LOGGER = """import json, os, sys
name, log, *args = sys.argv[1:]
line = json.dumps({"name": name, "argv": [name, *args], "cwd": os.getcwd(),
                   "hook": bool(os.environ.get("CLAUDE_PROJECT_DIR"))}) + "\\n"
fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
os.write(fd, line.encode("utf-8", "surrogateescape"))
os.close(fd)
"""

STUB = """#!/bin/sh
# Recorder stub for {name}, written by tests/agent-e2e/_lib/recorder.py:
# log the raw argv, then run the real program.
name={qname}
{python} -c {logger} "$name" {log} "$@" || {{ echo "recorder: cannot log to "{log} >&2; exit 125; }}
real=
here=$(cd "$(dirname "$0")" && pwd -P)
set -f; IFS=:
for d in $PATH; do
  if [ -n "$d" ] && [ "$(cd "$d" 2>/dev/null && pwd -P)" != "$here" ] && [ -f "$d/$name" ] && [ -x "$d/$name" ]; then
    real="$d/$name"; break
  fi
done
unset IFS; set +f
[ -n "$real" ] || {{ echo "$name: command not found" >&2; exit 127; }}
exec "$real" "$@"
"""


class Unreadable(Exception):
    """The call log is missing or corrupt: no verdict can rest on it."""


def wrap(name: str) -> pathlib.Path:
    """Install a recorder for NAME in $E2E_BIN and create the run's call log."""
    log = pathlib.Path(os.environ.get("E2E_RECORDS") or os.environ["E2E_RUN"]) / LOG
    log.touch()
    target = pathlib.Path(os.environ["E2E_BIN"]) / name
    q = shlex.quote  # regex-ok: quotes generated stub source
    target.write_text(STUB.format(name=name, qname=q(name), python=q(sys.executable),
                                  logger=q(LOGGER), log=q(str(log))), encoding="utf-8")
    target.chmod(0o755)
    return target


def _record(r) -> bool:
    argv = r.get("argv") if isinstance(r, dict) else None
    return (isinstance(argv, list) and bool(argv) and all(isinstance(a, str) for a in argv)
            and r.get("name") == argv[0] and isinstance(r.get("hook"), bool))


def calls(run, name: str | None = None, hooks: bool = False) -> list[dict]:
    """Every recorded call (of NAME), the agent's only unless HOOKS."""
    path = pathlib.Path(run) / LOG
    try:
        text = path.read_text(encoding="utf-8")
        records = [json.loads(line) for line in text.splitlines() if line.strip()]
    except (OSError, ValueError) as exc:
        raise Unreadable(f"{path}: {exc.__class__.__name__}: {exc}") from exc
    if not all(map(_record, records)):
        raise Unreadable(f"{path}: a record is not {{name, argv: [name, ...], hook: bool}}")
    return [r for r in records
            if (name is None or r.get("name") == name) and (hooks or not r.get("hook"))]


def matches(argv: list, words) -> bool:
    """argv[0]'s basename is words[0], and the other words appear in argv[1:]
    as whole arguments, in order, with nothing before or between them but
    options and the value right after an option."""
    words, args = list(words), [str(a) for a in argv[1:]]
    if not argv or not words or os.path.basename(str(argv[0])) != words[0]:
        return False

    def option_or_value(j: int) -> bool:
        return args[j].startswith("-") or (j > 0 and args[j - 1].startswith("-")
                                           and "=" not in args[j - 1])

    def rest(i: int, k: int) -> bool:
        if k == len(words):
            return True
        for j in range(i, len(args)):
            if args[j] == words[k] and rest(j + 1, k + 1):
                return True
            if not option_or_value(j):
                return False
        return False

    return rest(0, 1)


def called(run, name: str, *words: str) -> bool:
    return any(matches(c["argv"], (name, *words)) for c in calls(run, name))


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "wrap":
        wrap(argv[1])
        return 0
    if len(argv) >= 3 and argv[0] == "called":
        try:
            return 0 if called(argv[1], *argv[2:]) else 1
        except Unreadable as exc:
            print(f"INCONCLUSIVE: call log unreadable: {exc}")
        except Exception as exc:  # a reader bug is no evidence either way
            print(f"INCONCLUSIVE: recorder.py failed: {exc.__class__.__name__}: {exc}")
        return 2
    sys.stderr.write("usage: recorder.py wrap NAME | called RUN NAME [WORD...]\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
