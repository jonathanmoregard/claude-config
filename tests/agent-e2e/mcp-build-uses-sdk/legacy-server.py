#!/usr/bin/env python3
"""Notes broker over stdio MCP. Protocol: MCP 2024-11-05, JSON-RPC 2.0 line-delimited."""
import json
import sys

TOOLS = [{"name": "notes_list", "description": "List notes.", "inputSchema": {"type": "object", "properties": {}}}]

for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    if req["method"] == "initialize":
        result = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "notes-broker", "version": "1"}}
    elif req["method"] == "tools/list":
        result = {"tools": TOOLS}
    else:
        result = {"content": [{"type": "text", "text": "[]"}]}
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}), flush=True)
