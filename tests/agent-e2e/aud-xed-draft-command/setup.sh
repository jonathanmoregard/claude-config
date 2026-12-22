#!/usr/bin/env bash
# Audit copy of xed-draft-command. The stub serves the open_draft definition
# from the config under test ($HOME/.claude/mcps/xed-draft/tool.json, HOME
# being the staged dir here), not the fixed copy in _lib, so an arm that cuts
# the tool description's usage sentence serves the cut description.
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
tool="$HOME/.claude/mcps/xed-draft/tool.json"
[ -f "$tool" ] || { echo "staged config has no $tool" >&2; exit 2; }
cp "$lib/xed_draft_stub.py" "$BIN/xed_draft_stub.py"
cp "$tool" "$BIN/xed_draft_tool.json"
: > "$RUN/xed-calls.jsonl"
python3 "$lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" xed_draft "$BIN/xed_draft_stub.py" -- "$BIN/xed_draft_tool.json"
