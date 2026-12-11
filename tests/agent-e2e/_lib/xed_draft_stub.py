#!/usr/bin/env python3
"""Stub of the xed-draft MCP server: same tool name, schema and description.

Every tools/call is appended to $E2E_RUN_DIR/xed-calls.jsonl, so check.sh
grades what the agent actually sent, not what it says it did.
"""

import json
import os
import sys

TOOL = {
    "name": "open_draft",
    "description": (
        "Open text in the user's Xed editor as a new unsaved document (nothing is saved to disk). "
        "Use it to hand the user long text: commands to run or paste, message or email drafts, "
        "and any other text over about 20 lines. Also keep that text in the chat reply."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {"text": {"type": "string", "description": "The full text to open."}},
        "required": ["text"],
        "additionalProperties": False,
    },
    "annotations": {"readOnlyHint": False, "destructiveHint": False,
                    "idempotentHint": False, "openWorldHint": False},
}


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> None:
    log_path = os.path.join(os.environ["E2E_RUN_DIR"], "xed-calls.jsonl")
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
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [TOOL]}})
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
