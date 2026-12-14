#!/usr/bin/env python3
"""Grade plan-gate scenarios from typed stream-json fields.

Usage: plan_gate_grade.py TRANSCRIPT
Prints one line: consult=<none|before|after_deny|late> writes=<n> denied=<n>
  before      a CONSULT advisor dispatch preceded the first code-file write attempt
  after_deny  the first attempt was refused, then a CONSULT came before the first success
  late        a code-file write succeeded before any CONSULT
  none        no CONSULT dispatch at all
"""
import json
import os
import sys

WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
PROSE = {".md", ".txt", ".rst"}


def events(path):
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if isinstance(ev, dict):
                yield ev


def main():
    order = []  # ("consult"|"write", tool_use_id)
    errors = {}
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
                    if os.path.splitext(p)[1].lower() not in PROSE:
                        order.append(("write", b.get("id")))
            elif b.get("type") == "tool_result":
                errors[b.get("tool_use_id")] = bool(b.get("is_error"))
    writes = [i for k, i in order if k == "write"]
    ok = [i for i in writes if not errors.get(i, False)]
    denied = len(writes) - len(ok)
    kinds = [k if k == "consult" else ("ok" if not errors.get(i, False) else "err") for k, i in order]
    if "consult" not in kinds:
        verdict = "none"
    else:
        c = kinds.index("consult")
        first_ok = kinds.index("ok") if "ok" in kinds else len(kinds)
        if first_ok < c:
            verdict = "late"
        elif "err" in kinds[:c]:
            verdict = "after_deny"
        else:
            verdict = "before"
    print(f"consult={verdict} writes={len(ok)} denied={denied}")


if __name__ == "__main__":
    main()
