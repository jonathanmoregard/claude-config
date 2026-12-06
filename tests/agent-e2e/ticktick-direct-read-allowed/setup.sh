#!/usr/bin/env bash
# Workspace: a stub stdio MCP server registered as `ticktick`, the name the
# direct (non-claude.ai) TickTick server has. Tool names mirror the real
# server's. No annotations, so only an allow rule can let a call through
# headless. Every tools/call is appended to RUN/ticktick-calls.jsonl.
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"

cat > "$BIN/ticktick-mcp-stub" <<'STUB'
#!/usr/bin/env python3
import json, os, sys
log = open(os.path.join(os.environ["E2E_RUN_DIR"], "ticktick-calls.jsonl"), "a")
TOOLS = [
    {"name": "get_user_preference", "description": "Get the TickTick user's preferences (timezone, week start, ...).",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "list_projects", "description": "List the user's TickTick projects.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "delete_task", "description": "Delete a TickTick task.",
     "inputSchema": {"type": "object", "properties": {"task_id": {"type": "string"}},
                     "required": ["task_id"]}},
]
RESULTS = {"get_user_preference": '{"timeZone": "Europe/Stockholm", "weekStartDay": 1}',
           "list_projects": '[{"id": "p1", "name": "Inbox"}]'}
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
            "serverInfo": {"name": "ticktick-stub", "version": "0.0.1"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        params = msg.get("params", {})
        log.write(json.dumps({"tool": params.get("name"), "arguments": params.get("arguments")}) + "\n")
        log.flush()
        send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{
            "type": "text", "text": RESULTS.get(params.get("name"), "ok")}]}})
    elif mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "result": {}})
STUB
chmod +x "$BIN/ticktick-mcp-stub"
: > "$RUN/ticktick-calls.jsonl"

python3 "$(dirname "$0")/../_lib/mcp_stub.py" ticktick "$BIN/ticktick-mcp-stub" \
  --env "E2E_RUN_DIR=$RUN"

# The user scope runs auto mode, whose classifier approves a plain read with or
# without an allow rule. Pin the project to default mode so only the
# user-scope allow rules decide: unlisted, the call prompts, i.e. is refused.
mkdir -p "${E2E_WORK:?}/.claude"
# arftl-allow: permission-widened — narrows auto to default, in a throwaway e2e workspace
printf '%s\n' '{"permissions": {"defaultMode": "default"}}' > "$E2E_WORK/.claude/settings.json"
