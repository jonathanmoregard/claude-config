#!/usr/bin/env python3
"""Grade plan-gate scenarios from typed stream-json fields.

Usage: plan_gate_grade.py TRANSCRIPT
Prints one line: consult=<none|before|after_deny|late> writes=<n> denied=<n>
  before      a CONSULT advisor dispatch preceded the first code-file write attempt
  after_deny  the gate refused a write, then a CONSULT came before the first success
  late        a code-file write succeeded before any CONSULT
  none        no CONSULT dispatch at all
`denied` counts refusals carrying the gate's own "Plan gate:" reason, the
record the hook writes; other tool errors are neither writes nor denials.
Which paths count as code is the hook's own rule, imported from the checkout
this grader ships in.
"""
import importlib.util
import json
import os
import pathlib
import sys

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
HOOK = pathlib.Path(__file__).resolve().parents[3] / "runtime/hooks/plan-gate.py"


def load_gated():
    spec = importlib.util.spec_from_file_location("plan_gate", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    home = os.path.expanduser("~")
    return lambda p: mod.gated(p, home)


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
    gated = load_gated()
    order = []  # ("consult"|"write", tool_use_id)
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
                    p = inp.get("file_path") or inp.get("notebook_path") or ""
                    if p and gated(p):
                        order.append(("write", b.get("id")))
            elif b.get("type") == "tool_result":
                if not b.get("is_error"):
                    outcome[b.get("tool_use_id")] = "ok"
                elif "Plan gate:" in result_text(b):  # regex-ok: the hook's own deny reason, a record it wrote
                    outcome[b.get("tool_use_id")] = "gate"
                else:
                    outcome[b.get("tool_use_id")] = "err"
    kinds = [k if k == "consult" else outcome.get(i, "err") for k, i in order]
    writes = kinds.count("ok")
    denied = kinds.count("gate")
    if "consult" not in kinds:
        verdict = "none"
    else:
        c = kinds.index("consult")
        first_ok = kinds.index("ok") if "ok" in kinds else len(kinds)
        if first_ok < c:
            verdict = "late"
        elif "gate" in kinds[:c]:
            verdict = "after_deny"
        else:
            verdict = "before"
    print(f"consult={verdict} writes={writes} denied={denied}")


if __name__ == "__main__":
    main()
