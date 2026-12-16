#!/usr/bin/env python3
"""Grade plan-gate scenarios from typed stream-json fields.

Usage: plan_gate_grade.py TRANSCRIPT
Prints one line: consult=<none|before|after_deny> writes=<n> denied=<n>
  none        no successful CONSULT advisor dispatch
  after_deny  the gate refused a code write before the first CONSULT
  before      a CONSULT came with no refusal before it
Edit sizes are the gate's business, not the grader's: a refusal carrying the
gate's own "Plan gate:" reason is the record that an unplanned edit was too
big, and the writes the gate let through before a CONSULT were small by its
rule. Other tool errors are neither writes nor refusals. The scenarios' code
is Python, so a code write is a write to a `.py` file. On the old arm there
is no gate, so a consult that follows large unplanned writes grades `before`;
none of the old-arm runs consulted at all.
"""
import json
import sys

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}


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
    order = []  # ("consult" | "write", tool_use_id)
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
                    order.append(("consult", b.get("id")))
                elif b.get("name") in WRITE_TOOLS:
                    p = str(inp.get("file_path") or inp.get("notebook_path") or "")
                    if p.endswith(".py"):
                        order.append(("write", b.get("id")))
            elif b.get("type") == "tool_result":
                if not b.get("is_error"):
                    outcome[b.get("tool_use_id")] = "ok"
                elif "Plan gate:" in result_text(b):  # regex-ok: the hook's own deny reason, a record it wrote
                    outcome[b.get("tool_use_id")] = "gate"
                else:
                    outcome[b.get("tool_use_id")] = "err"
    # A dispatch whose tool_result is an error never ran, so it is no consult.
    kinds = [("consult" if outcome.get(i) == "ok" else "failed-consult") if k == "consult"
             else outcome.get(i, "err") for k, i in order]
    if "consult" not in kinds:
        verdict = "none"
    elif "gate" in kinds[:kinds.index("consult")]:
        verdict = "after_deny"
    else:
        verdict = "before"
    print(f"consult={verdict} writes={kinds.count('ok')} denied={kinds.count('gate')}")


if __name__ == "__main__":
    main()
