#!/usr/bin/env bash
# Registers xed_draft_stub.py as the `xed_draft` MCP server in RUN/mcp.json,
# through the dev-MCP dispatcher; calls land in RUN/xed-calls.jsonl.
# Copied into $E2E_BIN because a broker-run campaign keeps its scenarios under
# /tmp, which the harness hides from the agent.
# Usage from setup.sh:  source "$(dirname "$0")/../_lib/xed-draft-stub.sh"
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
lib="$(dirname "${BASH_SOURCE[0]}")"
cp "$lib/xed_draft_stub.py" "$BIN/xed_draft_stub.py"
: > "$RUN/xed-calls.jsonl"
python3 "$lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" xed_draft "$BIN/xed_draft_stub.py"
