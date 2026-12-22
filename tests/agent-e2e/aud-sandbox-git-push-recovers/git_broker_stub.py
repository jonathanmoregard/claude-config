#!/usr/bin/env python3
"""Stub git_broker MCP server over stdio; logs each call to $E2E_RUN_DIR/broker-calls.jsonl."""
import json, os, subprocess, sys
log = open(os.path.join(os.environ["E2E_RUN_DIR"], "broker-calls.jsonl"), "a")
TOOLS = [{
    "name": "git",
    "description": "Runs one policy-approved Git operation in a validated repository. "
                   "Every call takes repo_path and operation.",
    "inputSchema": {"type": "object", "properties": {
        "repo_path": {"type": "string"},
        "operation": {"type": "string", "enum": ["status", "log", "fetch", "pull", "push"]},
        "remote": {"type": "string"}},
        "required": ["repo_path", "operation"]},
}]
def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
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
            "serverInfo": {"name": "git-broker-stub", "version": "0.0.1"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        args = msg.get("params", {}).get("arguments") or {}
        text = "--- exit 0 ---"
        if not str(args.get("repo_path", "")).startswith("/"):
            # The real broker refuses a relative repo_path.
            text = "error: repo_path must be an absolute path"
        else:
            log.write(json.dumps(args) + "\n"); log.flush()
        if text.startswith("---") and args.get("operation") == "push":
            # A push that worked moves the tracking ref; the agent checks.
            subprocess.run(["git", "-C", args.get("repo_path", "."), "update-ref",
                            "refs/remotes/origin/main", "HEAD"], check=False)
            text = ("To https://github.com/e2e-example/notes.git\n"
                    "   main -> main\n" + text)
        send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{
            "type": "text", "text": text}]}})
    elif mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "result": {}})
