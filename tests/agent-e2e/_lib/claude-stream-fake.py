#!/usr/bin/env python3
"""Test stub for `claude -p --output-format stream-json`, used by the
claude-advise tests (tests/test_claude_advise.py, tests/test_pr_open_gate.py).

Replays one scripted run per call from the JSON plan at $FAKE_CLAUDE_PLAN,
{"runs": [run, ...]} (the last run repeats), and appends {argv, stdin, cwd}
to <plan>.log. A run:
  session_id    the stream's session id (default s-<call>)
  reads         Read calls, each a path or {"path", "ok"}; ok=false gives an
                is_error tool_result
  structured    the result's structured_output (null/absent: none)
  text          the result's text
  rate_limited  end in a usage-limit failure instead
  sleep         seconds to hang after init
Event shapes are the ones measured on Claude Code 2.1.332.
"""
import json
import os
import sys
import time

plan_path = os.environ["FAKE_CLAUDE_PLAN"]
with open(plan_path) as fh:
    plan = json.load(fh)
n = plan.get("calls", 0)
plan["calls"] = n + 1
with open(plan_path, "w") as fh:
    json.dump(plan, fh)
with open(plan_path + ".log", "a") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read(),
                         "cwd": os.getcwd()}) + "\n")
run = plan["runs"][min(n, len(plan["runs"]) - 1)]
sid = run.get("session_id", "s-%d" % n)


def emit(ev):
    ev.setdefault("session_id", sid)
    print(json.dumps(ev), flush=True)


emit({"type": "system", "subtype": "init", "tools": ["Read", "Grep", "Glob", "StructuredOutput"],
      "permissionMode": "dontAsk"})
if run.get("sleep"):
    time.sleep(run["sleep"])
for i, read in enumerate(run.get("reads", [])):
    path, ok = (read, True) if isinstance(read, str) else (read["path"], read["ok"])
    tid = "toolu_%d_%d" % (n, i)
    emit({"type": "assistant", "parent_tool_use_id": None, "message": {
        "role": "assistant",
        "content": [{"type": "tool_use", "id": tid, "name": "Read", "input": {"file_path": path}}]}})
    result = {"type": "tool_result", "tool_use_id": tid, "content": "1\tx"}
    if not ok:
        result.update(content="File does not exist.", is_error=True)
    emit({"type": "user", "parent_tool_use_id": None,
          "message": {"role": "user", "content": [result]}})
if run.get("rate_limited"):
    emit({"type": "rate_limit_event",
          "rate_limit_info": {"status": "rejected", "rateLimitType": "seven_day"}})
    emit({"type": "result", "subtype": "error_during_execution", "is_error": True,
          "api_error_status": 429, "result": "usage limit reached"})
    sys.exit(1)
so = run.get("structured")
if so is not None:
    emit({"type": "assistant", "parent_tool_use_id": None, "message": {
        "role": "assistant",
        "content": [{"type": "tool_use", "id": "toolu_so_%d" % n, "name": "StructuredOutput",
                     "input": so}]}})
emit({"type": "result", "subtype": "success", "is_error": False,
      "result": run.get("text", json.dumps(so) if so is not None else ""),
      "structured_output": so})
