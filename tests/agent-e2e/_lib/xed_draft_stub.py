#!/usr/bin/env python3
"""Stub of the xed-draft MCP server, serving a snapshot of the tool the real server
lists (xed_draft_tool.json; tests/ts/xed-draft.test.mts pins the two equal).

    xed_draft_stub.py TOOL_JSON

Every tools/call is appended to $E2E_RUN_DIR/xed-calls.jsonl, so check.sh
grades what the agent actually sent, not what it says it did. The first
tools/list touches $E2E_RUN_DIR/xed-tools-listed, so a check can tell an
agent that chose not to call the tool from one that never had it.
"""

import json
import os
import sys


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> None:
    with open(sys.argv[1], encoding="utf-8") as f:
        tool = json.load(f)
    run_dir = os.environ["E2E_RUN_DIR"]
    log_path = os.path.join(run_dir, "xed-calls.jsonl")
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
                "serverInfo": {"name": "xed-draft", "version": "1.0.0"}}})
        elif method == "tools/list":
            open(os.path.join(run_dir, "xed-tools-listed"), "a").close()
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [tool]}})
        elif method == "tools/call":
            params = msg.get("params", {})
            text = (params.get("arguments") or {}).get("text", "")
            with open(log_path, "a", encoding="utf-8") as log:
                log.write(json.dumps({"tool": params.get("name"), "text": text}) + "\n")
            lines = text.count("\n") + 1
            send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{
                "type": "text", "text": f"Opened in Xed as an unsaved draft ({lines} lines)."}]}})
        elif mid is not None:
            send({"jsonrpc": "2.0", "id": mid, "result": {}})


if __name__ == "__main__":
    main()
