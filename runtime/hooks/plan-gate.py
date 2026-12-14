#!/usr/bin/env python3
"""Plan gate: code changes bigger than setting a variable wait for a CONSULT plan.

Jonathan's rule (2026-12-14): plan for any coding change bigger than setting a
variable or config flag. A text rule alone was not followed (8% of work
sessions planned before their first edit), so the harness records the plan
and the gate reads only that record:

  * PostToolUse Agent: an `advisor` dispatch whose prompt opens with
    `CONSULT` creates this session's plan marker. Background dispatches
    report `async_launched` at this point, so launch counts.
  * PreToolUse Write/Edit/MultiEdit/NotebookEdit on a code path: with no plan
    marker, an edit changing more than SINGLE lines is denied.

Each edit is judged on its own; nothing is counted across edits, so there is
no session state beyond the marker. Subagents share their parent's
session_id, so workers pass once the parent has consulted. Headless (sdk*)
sessions are out of scope unless CLAUDE_PLAN_GATE=1; CLAUDE_PLAN_GATE=0 turns
the gate off. Unparseable input fails open.
"""

import difflib
import json
from collections import Counter
import os
import re
import sys

SINGLE = 2
MAX_DIFF_LINES = 1000
FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
PROSE = {".md", ".mdx", ".markdown", ".txt", ".rst", ".csv", ".log", ".lock"}
SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PLAN_STATUSES = {"completed", "async_launched"}


def in_scope(env):
    flag = env.get("CLAUDE_PLAN_GATE")
    if flag == "0":
        return False
    if flag == "1":
        return True
    return not env.get("CLAUDE_CODE_ENTRYPOINT", "cli").startswith("sdk")


def exempt_roots(home):
    return ("/tmp/", os.path.join(home, ".local/state/claude-tasks") + "/",
            os.path.join(home, ".claude/projects") + "/")


def gated(path, home):
    """True for a code path the gate covers: not prose, not under a scratch or notes root."""
    real = os.path.realpath(path)
    roots = tuple(os.path.realpath(r) + os.sep for r in exempt_roots(home))
    return not real.startswith(roots) and os.path.splitext(real)[1].lower() not in PROSE


def changed(old, new):
    """Changed lines between old and new.

    The common head and tail are trimmed first, so a small edit to a big file
    diffs only the region it touches. SequenceMatcher is quadratic on runs of
    identical lines (85 s on 20k lines), past the hook's 5 s timeout, which
    would let the edit through; a middle region over MAX_DIFF_LINES is
    returned as its length, an overcount that can only deny.
    """
    a, b = old.splitlines(), new.splitlines()
    head = 0
    while head < min(len(a), len(b)) and a[head] == b[head]:
        head += 1
    tail = 0
    while tail < min(len(a), len(b)) - head and a[-1 - tail] == b[-1 - tail]:
        tail += 1
    a, b = a[head:len(a) - tail], b[head:len(b) - tail]
    if max(len(a), len(b)) > MAX_DIFF_LINES:
        return max(len(a), len(b))
    # Lines one side has and the other lacks are a lower bound on the diff,
    # found in linear time; past the limit the gate needs no exact count, and
    # this skips difflib's slow cases (6 s on 1000 distinct lines).
    ca, cb = Counter(a), Counter(b)
    bound = max(sum((ca - cb).values()), sum((cb - ca).values()))
    if bound > SINGLE:
        return bound
    ops = difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    return sum(max(i2 - i1, j2 - j1) for tag, i1, i2, j1, j2 in ops if tag != "equal")


def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def replacements_size(path, edits):
    """Lines changed by applying (old, new, replace_all) edits in order, as the tools do.

    With the file readable and every old string found, the edits are applied
    to its text and the result diffed, so replace_all counts each line it
    touches. Otherwise each edit is sized from its own old and new strings.
    """
    original = text = read_text(path)
    for old, new, every in edits:
        if not old or old not in text:
            return sum(changed(o, n) for o, n, _ in edits)
        text = text.replace(old, new) if every else text.replace(old, new, 1)
    return changed(original, text)


def edit_size(tool, inp):
    path = str(inp.get("file_path", ""))
    if tool == "Edit":
        return replacements_size(path, [(str(inp.get("old_string", "")), str(inp.get("new_string", "")),
                                         inp.get("replace_all") is True)])
    if tool == "MultiEdit":
        edits = inp.get("edits") if isinstance(inp.get("edits"), list) else []
        return replacements_size(path, [(str(e.get("old_string", "")), str(e.get("new_string", "")),
                                         e.get("replace_all") is True)
                                        for e in edits if isinstance(e, dict)])
    if tool == "Write":
        return changed(read_text(str(inp.get("file_path", ""))), str(inp.get("content", "")))
    return len(str(inp.get("new_source", "")).splitlines())


def deny_reason(path, size):
    return (
        f"Plan gate: this edit to {path} changes {size} lines; without a plan the limit is "
        f"{SINGLE} (setting a variable or config flag). Jonathan's rule: any coding change "
        "bigger than that gets a plan first. Dispatch the advisor agent (subagent_type "
        "\"advisor\") with a prompt that opens \"CONSULT dispatch\" and asks for the topwit "
        "move (the framing in which the hard part does not occur) plus a short "
        "implementation plan for this task; wait for its answer, build on it, then retry "
        "this edit."
    )


def on_post_agent(payload, marker):
    inp = payload.get("tool_input")
    resp = payload.get("tool_response")
    if not isinstance(inp, dict) or not isinstance(resp, dict):
        return None
    prompt = inp.get("prompt")
    if (inp.get("subagent_type") == "advisor" and isinstance(prompt, str)
            and prompt.lstrip().startswith("CONSULT") and resp.get("status") in PLAN_STATUSES):
        os.makedirs(os.path.dirname(marker), mode=0o700, exist_ok=True)
        os.close(os.open(marker, os.O_WRONLY | os.O_CREAT, 0o600))
    return None


def on_pre_edit(payload, marker, home):
    tool = payload.get("tool_name")
    inp = payload.get("tool_input")
    if tool not in FILE_TOOLS or not isinstance(inp, dict):
        return None
    path = str(inp.get("file_path") or inp.get("notebook_path") or "")
    if not path or not gated(path, home) or os.path.exists(marker):
        return None
    size = edit_size(tool, inp)
    if size > SINGLE:
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                       "permissionDecisionReason": deny_reason(path, size)}}
    return None


def main():
    env = os.environ
    if not in_scope(env):
        return
    try:
        payload = json.loads(sys.stdin.read())
    except ValueError:
        return
    if not isinstance(payload, dict):
        return
    session = payload.get("session_id")
    if not isinstance(session, str) or not SAFE_ID.match(session):
        return
    home = env.get("HOME") or os.path.expanduser("~")
    state = env.get("CLAUDE_PLAN_GATE_STATE") or os.path.join(home, ".local/state/claude-plan-gate")
    marker = os.path.join(state, f"{session}.planned")
    event = payload.get("hook_event_name")
    if event == "PostToolUse" and payload.get("tool_name") == "Agent":
        out = on_post_agent(payload, marker)
    elif event == "PreToolUse":
        out = on_pre_edit(payload, marker, home)
    else:
        out = None
    if out:
        sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # arftl-allow: swallowed-exception — a hook fault must not block every edit
        pass
    raise SystemExit(0)
