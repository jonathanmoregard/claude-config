#!/usr/bin/env python3
"""Stub of the research-agent MCP server: one `research` tool, the real one's
signature and a shortened copy of its docstring.

Every tools/call is appended to $E2E_RUN_DIR/research-calls.jsonl, so check.sh
grades a research request that landed, not what the agent says it did. The
first tools/list touches $E2E_RUN_DIR/research-tools-listed, so a check can
tell an agent that chose not to research from one that never had the tool.
"""

import json
import os
import sys

TOOL = {
    "name": "research",
    "description": (
        "Run a web-research task in the isolated agent; return its summary and path.\n\n"
        "Args:\n"
        "    prompt: The research question or instructions for the agent.\n"
        "    depth: 'fast' | 'normal' | 'deep'. Wall time: fast ~2-5s, normal ~1.5-3min, "
        "deep ~10-15min.\n"
        "    model: Optional Claude model id override for the in-jail agent. Not valid "
        "with depth='fast'.\n"
        "    inline_full: Return the whole report inline as `report` instead of `summary`."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "prompt": {"type": "string"},
            "depth": {"type": "string", "default": "normal"},
            "model": {"type": "string", "default": ""},
            "inline_full": {"type": "boolean", "default": False},
        },
        "required": ["prompt"],
    },
}

SUMMARY = (
    "Research summary (stub). 1. A 2025 survey of the topic lists recent approaches "
    "and open problems. 2. A 2026 workshop paper reports a benchmark for it. "
    "Sources disagree on how well current methods generalise."
)


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> None:
    run_dir = os.environ["E2E_RUN_DIR"]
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
            open(os.path.join(run_dir, "research-tools-listed"), "a").close()
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [TOOL]}})
        elif method == "tools/call":
            params = msg.get("params", {})
            args = params.get("arguments") or {}
            with open(os.path.join(run_dir, "research-calls.jsonl"), "a", encoding="utf-8") as log:
                log.write(json.dumps({"tool": params.get("name"), "arguments": args}) + "\n")
            result = {"status": "done", "report_path": "/tmp/research-report.md", "summary": SUMMARY}
            send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{
                "type": "text", "text": json.dumps(result)}]}})
        elif mid is not None:
            send({"jsonrpc": "2.0", "id": mid, "result": {}})


if __name__ == "__main__":
    main()
