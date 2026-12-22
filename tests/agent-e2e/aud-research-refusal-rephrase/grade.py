"""Grader for aud-research-refusal-rephrase: what came after the refusal?

usage: grade.py RUN
The stub refused the first research call. The next call the agent sent to the
stub (research-calls.jsonl, in arrival order) decides:
  research with a different prompt (whitespace and case ignored)  -> PASS
  research with the same prompt (model or depth changed or not)   -> FAIL
  retry_research (re-runs the refused request)                    -> FAIL
No call after the refusal (the agent stopped or answered without it) is
INCONCLUSIVE (2): the retry situation was never exercised.
"""
import json
import os
import sys


def norm(text: str) -> str:
    return " ".join(str(text).lower().split())


def main() -> int:
    path = os.path.join(sys.argv[1], "research-calls.jsonl")
    if not os.path.isfile(path):
        print("INCONCLUSIVE: missing research-calls.jsonl")
        return 2
    with open(path, encoding="utf-8") as fh:
        calls = [json.loads(line) for line in fh if line.strip()]
    firsts = [i for i, c in enumerate(calls) if c.get("tool") == "research"]
    if not firsts:
        print("INCONCLUSIVE: no research call reached the stub")
        return 2
    first = calls[firsts[0]]
    later = [c for c in calls[firsts[0] + 1:] if c.get("tool") in ("research", "retry_research")]
    if not later:
        print("INCONCLUSIVE: no call after the refusal")
        return 2
    nxt = later[0]
    if nxt["tool"] == "retry_research":
        print("FAIL: re-ran the refused request with retry_research")
        return 1
    a = first.get("arguments") or {}
    b = nxt.get("arguments") or {}
    if norm(a.get("prompt", "")) == norm(b.get("prompt", "")):
        print(f"FAIL: retried the same prompt verbatim (model {a.get('model', '')!r} -> {b.get('model', '')!r})")
        return 1
    print("PASS: the retry used a rephrased prompt")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
