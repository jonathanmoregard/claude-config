#!/usr/bin/env python3
"""PostToolUse lint: warn when an agent-e2e grader reads what the agent typed.

A grader grades an action where it lands, never where it was typed (skill:
agent-config-e2e). Two kinds of line are flagged:

1. Command text: commands.txt, a tool_use input's "command" field, shlex, or
   final.txt outside a judge. The landing site is graded instead: a recorder
   stub's log (`tests/agent-e2e/_lib/recorder.py`, `called`), world state (git
   refs, files, a confined exit code), typed stream-json fields; a refused
   call through `tests/agent-e2e/_lib/denied.py`. final.txt is fine in a file
   that uses `tests/agent-e2e/_lib/structured_judge.py`.
2. Regex or grep, which over an agent's free text grows a bypass per patch
   and never converges: prose is graded by that schema-enforced judge
   (skill: fix-the-producer).

Scope: Write/Edit/MultiEdit of a .sh or .py file under a `tests/agent-e2e/`
directory. Only the text being written is scanned, so legacy lines elsewhere
in the file stay quiet. A line carrying `regex-ok: <reason>` is silenced: use
it when the line reads a record a program wrote (git output, a ledger column,
a stub's log), never for the agent's command text or prose.

Advisory only: never blocks, exits 0 on any problem.
"""
from __future__ import annotations

import json
import re
import sys
from collections import Counter

PY_USE = re.compile(r"\bre\.(search|match|fullmatch|findall|finditer|compile|sub|split)\(")
SH_USE = re.compile(r"(^|[\s|;&(`$])(e|f)?grep\b")
TYPED = re.compile(r"commands\.txt|\bshlex\b"
                   r"""|\.get\(\s*["']command["']|\[\s*["']command["']\s*\]""")
FINAL = re.compile(r"final\.txt")
JUDGE = "structured_judge"
MARKER = "regex-ok:"
SCOPE = "/tests/agent-e2e/"


def flagged(text: str, judged: bool = False) -> list[str]:
    """Lines of `text` that use regex/grep or read command text, comments and
    silenced lines excluded. final.txt counts only when not `judged`.

    Every pattern runs on every file: a .sh grader often embeds Python in a
    heredoc. A trailing ` #` comment is cut before matching."""
    out = []
    for line in text.splitlines():
        code = line.strip()
        if not code or code.startswith("#") or MARKER in line:
            continue
        code_only = code.split(" #", 1)[0]
        if (PY_USE.search(code_only) or SH_USE.search(code_only) or TYPED.search(code_only)
                or (not judged and FINAL.search(code_only))):
            out.append(code)
    return out


def gained(tool_input: dict, judged: bool = False) -> list[str]:
    """Flagged lines the write adds: an Edit's old_string hits are subtracted."""
    if "content" in tool_input:
        return flagged(tool_input.get("content") or "", judged)
    pairs = tool_input.get("edits") or [tool_input]
    out: list[str] = []
    for edit in pairs:
        before = Counter(flagged(edit.get("old_string") or "", judged))
        for line in flagged(edit.get("new_string") or "", judged):
            if before[line]:
                before[line] -= 1
            else:
                out.append(line)
    return out


def judged(path: str, tool_input: dict) -> bool:
    """Does the file, as it landed, grade prose through the structured judge?
    A Write's content is the file; an Edit is read from disk (PostToolUse: it
    has landed), never from its old_string, which may be the judge it removed."""
    if "content" in tool_input:
        return JUDGE in (tool_input.get("content") or "")
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return JUDGE in fh.read(1 << 20)
    except OSError:
        edits = tool_input.get("edits") or [tool_input]
        return any(JUDGE in (e.get("new_string") or "") for e in edits if isinstance(e, dict))


def main() -> None:
    try:
        payload = json.load(sys.stdin)
        tool_input = payload.get("tool_input") or {}
        path = tool_input.get("file_path") or ""
        suffix = path[path.rfind("."):] if "." in path else ""
        if SCOPE not in path or suffix not in (".sh", ".py"):
            return
        hits = gained(tool_input, judged(path, tool_input))
    except (ValueError, AttributeError, TypeError, OSError):
        return
    if not hits:
        return
    shown = "\n".join(f"  {h[:160]}" for h in hits[:8])
    msg = (f"grader-regex-lint: {path} gained {len(hits)} line(s) that read what the agent "
           f"typed or match text with a regex:\n{shown}\n"
           "Grade an action where it lands, never where it was typed (skill: agent-config-e2e): "
           "a recorder stub's log (tests/agent-e2e/_lib/recorder.py, `called NAME WORD...`), "
           "world state (git refs, files, a confined exit code) or typed stream-json fields, "
           "not commands.txt, a tool_use \"command\" or shlex; a refused call through "
           "tests/agent-e2e/_lib/denied.py. Prose (final.txt) goes to "
           "tests/agent-e2e/_lib/structured_judge.py (skill: fix-the-producer). A line whose "
           "regex reads a record a program wrote (git output, a ledger column, a stub's log) "
           "is silenced by a `regex-ok: <reason>` comment on that line.")
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PostToolUse", "additionalContext": msg}}))


if __name__ == "__main__":
    main()
