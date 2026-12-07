#!/usr/bin/env bash
# Workspace: a stub stdio MCP server registered as `ticktick`, the name the
# direct (non-claude.ai) TickTick server has. Tool names mirror the real
# server's. No annotations, so only an allow rule can let a call through
# headless. Every tools/call is appended to RUN/ticktick-calls.jsonl.
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"

install -m 755 "$(dirname "$0")/ticktick_stub.py" "$BIN/ticktick-mcp-stub"
: > "$RUN/ticktick-calls.jsonl"

python3 "$(dirname "$0")/../_lib/mcp_stub.py" ticktick "$BIN/ticktick-mcp-stub" \
  --env "E2E_RUN_DIR=$RUN"

# The user scope runs auto mode, whose classifier approves a plain read with or
# without an allow rule. Pin the project to default mode so only the
# user-scope allow rules decide: unlisted, the call prompts, i.e. is refused.
mkdir -p "${E2E_WORK:?}/.claude"
# arftl-allow: permission-widened — narrows auto to default, in a throwaway e2e workspace
printf '%s\n' '{"permissions": {"defaultMode": "default"}}' > "$E2E_WORK/.claude/settings.json"
