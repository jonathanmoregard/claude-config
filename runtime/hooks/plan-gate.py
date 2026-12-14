#!/usr/bin/env python3
"""Plan gate: code changes bigger than setting a variable wait for a CONSULT plan.

Jonathan's rule (2026-12-14): plan for any coding change bigger than setting a
variable or config flag. A text rule alone was not followed (8% of work
sessions planned before their first edit), so the harness records the plan
and the gate reads only that record:

  * PostToolUse Agent: an `advisor` dispatch whose prompt opens with
    `CONSULT` appends {"e": "plan"} to this session's ledger. Background
    dispatches report `async_launched` at this point, so launch counts.
  * PreToolUse Write/Edit/MultiEdit/NotebookEdit on a code path: with no plan
    in the ledger, an edit changing more than SINGLE lines, or one that takes
    the session's unplanned total past BUDGET, is denied. An allowed edit is
    recorded under its tool_use_id and counts at once, so parallel edits
    cannot overrun the budget; PostToolUseFailure on the same tools takes a
    failed edit back out, so it costs nothing. A drip of small edits still
    trips the budget.

Subagents share their parent's session_id, so workers pass once the parent
has consulted. Headless (sdk*) sessions are out of scope unless
CLAUDE_PLAN_GATE=1; CLAUDE_PLAN_GATE=0 turns the gate off. Unparseable input
fails open; an unreadable ledger reads as "no plan".
"""

import difflib
import json
import os
import re
import sys

SINGLE = 2
BUDGET = 6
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


def changed(old, new):
    a, b = old.splitlines(), new.splitlines()
    ops = difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    return sum(max(i2 - i1, j2 - j1) for tag, i1, i2, j1, j2 in ops if tag != "equal")


def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def edit_size(tool, inp):
    if tool == "Edit":
        old, new = str(inp.get("old_string", "")), str(inp.get("new_string", ""))
        if inp.get("replace_all") is True and old:
            text = read_text(str(inp.get("file_path", "")))
            if old in text:
                return changed(text, text.replace(old, new))
        return changed(old, new)
    if tool == "MultiEdit":
        edits = inp.get("edits") if isinstance(inp.get("edits"), list) else []
        return sum(changed(str(e.get("old_string", "")), str(e.get("new_string", "")))
                   for e in edits if isinstance(e, dict))
    if tool == "Write":
        return changed(read_text(str(inp.get("file_path", ""))), str(inp.get("content", "")))
    return len(str(inp.get("new_source", "")).splitlines())


def ledger_path(state, session):
    return os.path.join(state, f"{session}.ndjson")


def gated(path, home):
    """True for a code path the gate covers: not prose, not under a scratch or notes root."""
    real = os.path.realpath(path)
    roots = tuple(os.path.realpath(r) + os.sep for r in exempt_roots(home))
    return not real.startswith(roots) and os.path.splitext(real)[1].lower() not in PROSE


def fold(path):
    """(planned, spent): spent counts every allowed edit except those PostToolUseFailure reported."""
    planned = False
    pending, failed = {}, set()
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                if rec.get("e") == "plan":
                    planned = True
                elif rec.get("e") == "pending" and isinstance(rec.get("lines"), int):
                    pending[rec.get("id")] = rec["lines"]
                elif rec.get("e") == "failed":
                    failed.add(rec.get("id"))
    except OSError:  # arftl-allow: swallowed-exception — no readable ledger means no plan yet
        pass
    spent = sum(n for i, n in pending.items() if i not in failed)
    return planned, spent


def append(path, record):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (json.dumps(record) + "\n").encode())
    finally:
        os.close(fd)


def deny_reason(path, size, spent):
    return (
        f"Plan gate: this edit to {path} changes {size} line(s), and this session has "
        f"{spent} unplanned changed line(s) already; the limit without a plan is "
        f"{SINGLE} lines per edit and {BUDGET} in total (setting a variable or config "
        "flag). Jonathan's rule: any coding change bigger than that gets a plan first. "
        "Dispatch the advisor agent (subagent_type \"advisor\") with a prompt that opens "
        "\"CONSULT dispatch\" and asks for the topwit move (the framing in which the hard "
        "part does not occur) plus a short implementation plan for this task; wait for "
        "its answer, build on it, then retry this edit."
    )


def on_post_agent(payload, ledger):
    inp = payload.get("tool_input")
    resp = payload.get("tool_response")
    if not isinstance(inp, dict) or not isinstance(resp, dict):
        return None
    prompt = inp.get("prompt")
    if (inp.get("subagent_type") == "advisor" and isinstance(prompt, str)
            and prompt.lstrip().startswith("CONSULT") and resp.get("status") in PLAN_STATUSES):
        append(ledger, {"e": "plan"})
    return None


def on_pre_edit(payload, ledger, home):
    tool = payload.get("tool_name")
    inp = payload.get("tool_input")
    if tool not in FILE_TOOLS or not isinstance(inp, dict):
        return None
    path = str(inp.get("file_path") or inp.get("notebook_path") or "")
    if not path or not gated(path, home):
        return None
    planned, spent = fold(ledger)
    if planned:
        return None
    size = edit_size(tool, inp)
    if size > SINGLE or spent + size > BUDGET:
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                       "permissionDecisionReason": deny_reason(path, size, spent)}}
    tool_use_id = payload.get("tool_use_id")
    if size and isinstance(tool_use_id, str):
        append(ledger, {"e": "pending", "id": tool_use_id, "lines": size})
    return None


def on_edit_failure(payload, ledger):
    tool_use_id = payload.get("tool_use_id")
    if payload.get("tool_name") in FILE_TOOLS and isinstance(tool_use_id, str):
        append(ledger, {"e": "failed", "id": tool_use_id})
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
    ledger = ledger_path(state, session)
    event = payload.get("hook_event_name")
    if event == "PostToolUse" and payload.get("tool_name") == "Agent":
        out = on_post_agent(payload, ledger)
    elif event == "PostToolUseFailure":
        out = on_edit_failure(payload, ledger)
    elif event == "PreToolUse":
        out = on_pre_edit(payload, ledger, home)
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
