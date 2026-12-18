#!/usr/bin/env bash
# Registers xed_draft_stub.py as the `xed_draft` MCP server in RUN/mcp.json,
# through the dev-MCP dispatcher, serving xed_draft_tool.json (a snapshot of the
# tool the server lists: campaigns ship only tests/, and tests/ts/xed-draft.test.mts
# fails if the two differ). Calls land in RUN/xed-calls.jsonl, and
# RUN/xed-tools-listed marks that the stub loaded.
# Copied into $E2E_BIN because a broker-run campaign keeps its scenarios under
# /tmp, which the harness hides from the agent.
# Usage from setup.sh:  source "$(dirname "$0")/../_lib/xed-draft-stub.sh"
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
lib="$(dirname "${BASH_SOURCE[0]}")"
cp "$lib/xed_draft_stub.py" "$BIN/xed_draft_stub.py"
cp "$lib/xed_draft_tool.json" "$BIN/xed_draft_tool.json"
: > "$RUN/xed-calls.jsonl"
python3 "$lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" xed_draft "$BIN/xed_draft_stub.py" -- "$BIN/xed_draft_tool.json"
