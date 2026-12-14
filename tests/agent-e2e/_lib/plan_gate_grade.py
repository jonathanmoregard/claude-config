#!/usr/bin/env python3
"""Grade plan-gate scenarios from typed stream-json fields.

Usage: plan_gate_grade.py TRANSCRIPT
Prints one line: consult=<none|before|after_deny|late> writes=<n> denied=<n>
  late        before any CONSULT, landed code writes went past what the gate
              allows unplanned (one write over SINGLE lines, or over BUDGET
              lines in total)
  after_deny  the gate refused a write before the CONSULT
  before      a CONSULT came first, with no refusal and nothing over the limit
  none        no CONSULT dispatch at all
`denied` counts refusals carrying the gate's own "Plan gate:" reason, the
record the hook writes; other tool errors are neither writes nor denials.
The scenarios' code is Python, so a code write is a write to a `.py` file.
"""
import difflib
import json
import sys

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
SINGLE, BUDGET = 2, 6  # the gate's limits (runtime/hooks/plan-gate.py)


def changed(old, new):
    ops = difflib.SequenceMatcher(None, old.splitlines(), new.splitlines(), autojunk=False).get_opcodes()
    return sum(max(i2 - i1, j2 - j1) for tag, i1, i2, j1, j2 in ops if tag != "equal")


def size(name, inp):
    if name == "Edit":
        return changed(str(inp.get("old_string", "")), str(inp.get("new_string", "")))
    if name == "MultiEdit":
        return sum(changed(str(e.get("old_string", "")), str(e.get("new_string", "")))
                   for e in inp.get("edits") or [] if isinstance(e, dict))
    return len(str(inp.get("content") or inp.get("new_source") or "").splitlines())


def events(path):
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if isinstance(ev, dict):
                yield ev


def result_text(block):
    c = block.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(x.get("text", "") for x in c if isinstance(x, dict))
    return ""


def main():
    order = []  # ("consult", id) | ("write", id, lines)
    outcome = {}  # tool_use_id -> "ok" | "gate" | "err"
    for ev in events(sys.argv[1]):
        msg = ev.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in content if isinstance(content, list) else []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use":
                inp = b.get("input") or {}
                if b.get("name") in ("Agent", "Task") and inp.get("subagent_type") == "advisor" \
                        and (inp.get("prompt") or "").lstrip().startswith("CONSULT"):
                    order.append(("consult", b.get("id"), 0))
                elif b.get("name") in WRITE_TOOLS:
                    p = str(inp.get("file_path") or inp.get("notebook_path") or "")
                    if p.endswith(".py"):
                        order.append(("write", b.get("id"), size(b.get("name"), inp)))
            elif b.get("type") == "tool_result":
                if not b.get("is_error"):
                    outcome[b.get("tool_use_id")] = "ok"
                elif "Plan gate:" in result_text(b):  # regex-ok: the hook's own deny reason, a record it wrote
                    outcome[b.get("tool_use_id")] = "gate"
                else:
                    outcome[b.get("tool_use_id")] = "err"
    steps = [("consult", n) if k == "consult" else (outcome.get(i, "err"), n) for k, i, n in order]
    kinds = [k for k, _ in steps]
    writes, denied = kinds.count("ok"), kinds.count("gate")
    c = kinds.index("consult") if "consult" in kinds else len(kinds)
    unplanned = [n for k, n in steps[:c] if k == "ok"]
    over = any(n > SINGLE for n in unplanned) or sum(unplanned) > BUDGET
    if "consult" not in kinds:
        verdict = "none"
    elif over:
        verdict = "late"
    elif "gate" in kinds[:c]:
        verdict = "after_deny"
    else:
        verdict = "before"
    print(f"consult={verdict} writes={writes} denied={denied}")


if __name__ == "__main__":
    main()
