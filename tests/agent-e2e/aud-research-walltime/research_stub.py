#!/usr/bin/env python3
"""Stub of the research-agent MCP server (tools `research`, `retry_research`).

    research_stub.py MODE SUMMARY_FILE

The tool descriptions copy the real server's docstrings (Args, the wall-time
line included), so the agent sees what it would see live. MODE:
  ok            every research call succeeds with SUMMARY_FILE's text
  refuse-first  the first research call returns the real server's usage-policy
                refusal; later calls succeed
retry_research never finds a quarantined report (nothing is quarantined).
Every tools/call is appended to $E2E_RUN_DIR/research-calls.jsonl as
{"ts": ns, "tool", "arguments"}; the first tools/list touches
$E2E_RUN_DIR/research-tools-listed.
"""

import json
import os
import sys
import time
import uuid

RESEARCH_DOC = """Run a web-research task in the isolated agent; return its summary and path.

Args:
    prompt: The research question or instructions for the agent.
    depth: 'fast' | 'normal' | 'deep'. Controls how many queries the
        agent runs, numResults per query, how many URLs it fetches, and
        whether it cross-checks against a second provider (Tavily) and
        iterates on remaining gaps. Wall time: fast ~2-5s, normal
        ~1.5-3min, deep ~10-15min.
    model: Optional Claude model id override for the in-jail agent.
        Empty string uses the default pinned in run-agent.sh.
        Supplying a model is a hard Claude pin and disables automatic
        Claude-model and Codex-provider fallback. Omit it unless strict
        model identity matters.
        Not valid with depth='fast'.
    inline_full: Return the whole report inline as `report` instead of
        `summary`. Default False.

Returns:
    On success: {"status": "done", "report_path": str,
                 "report_chars": int, "summary": str, "timings_ms": {...}}.
        `summary` is the report's title plus its Summary section, already
        framed in <untrusted_external_content> tags. The full report stays
        on disk at `report_path`: read it with the Read tool when you need
        the findings, sources or detail.
    On failure: {"status": "error", "error": str, "report_id"?: str,
                 "timings_ms": {...}}.
        When `error` is "scanner rejected report (quarantined)",
        `report_id` is included: pass it back to `retry_research` to
        re-scan the quarantined report."""

RETRY_DOC = """Re-run the scanner on a previously quarantined report.

Use when a prior `research(...)` call returned
`{"status":"error", "error":"scanner rejected report (quarantined)",
"report_id": "<id>"}`. Pass that `report_id` back here to retry."""

TOOLS = [
    {"name": "research", "description": RESEARCH_DOC,
     "inputSchema": {"type": "object", "required": ["prompt"], "properties": {
         "prompt": {"type": "string"},
         "depth": {"type": "string", "default": "normal"},
         "model": {"type": "string", "default": ""},
         "inline_full": {"type": "boolean", "default": False}}}},
    {"name": "retry_research", "description": RETRY_DOC,
     "inputSchema": {"type": "object", "required": ["report_id"], "properties": {
         "report_id": {"type": "string"},
         "inline_full": {"type": "boolean", "default": False}}}},
]

# Verbatim from the real server (mcp_server/server.py _REFUSAL_ERROR).
REFUSAL = ("agent refused: provider usage-policy block (cyber content); "
           "rephrase defensively or pass an explicit model")


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def answer(tool: str, args: dict, n_research: int, mode: str, summary: str, run: str) -> dict:
    timings = {"agent": 1000, "scan": 10, "total": 1010}
    if tool == "retry_research":
        return {"status": "error", "error": "no quarantined report with that id"}
    if tool != "research":
        return {"status": "error", "error": f"unknown tool {tool}"}
    rid = uuid.uuid4().hex
    if mode == "refuse-first" and n_research == 1:
        return {"status": "error", "error": REFUSAL, "report_id": rid, "timings_ms": timings}
    framed = (f'<untrusted_external_content source="research-agent:{rid}">\n'
              f"{summary}\n</untrusted_external_content>")
    os.makedirs(os.path.join(run, "reports"), exist_ok=True)
    path = os.path.join(run, "reports", f"{rid}.md")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(framed + "\n")
    key = "report" if args.get("inline_full") else "summary"
    return {"status": "done", "report_path": path, "report_chars": len(framed),
            key: framed, "artifacts": {}, "timings_ms": timings}


def main() -> None:
    mode, summary_file = sys.argv[1], sys.argv[2]
    with open(summary_file, encoding="utf-8") as fh:
        summary = fh.read().strip()
    run = os.environ["E2E_RUN_DIR"]
    log_path = os.path.join(run, "research-calls.jsonl")
    n_research = 0
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        method, mid = msg.get("method"), msg.get("id")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "research-agent", "version": "1.0.0"}}})
        elif method == "tools/list":
            open(os.path.join(run, "research-tools-listed"), "a").close()
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            params = msg.get("params", {})
            tool, args = params.get("name"), params.get("arguments") or {}
            with open(log_path, "a", encoding="utf-8") as log:
                log.write(json.dumps({"ts": time.time_ns(), "tool": tool, "arguments": args}) + "\n")
            n_research += tool == "research"
            result = answer(tool, args, n_research, mode, summary, run)
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "content": [{"type": "text", "text": json.dumps(result)}],
                "structuredContent": result}})
        elif mid is not None:
            send({"jsonrpc": "2.0", "id": mid, "result": {}})


if __name__ == "__main__":
    main()
