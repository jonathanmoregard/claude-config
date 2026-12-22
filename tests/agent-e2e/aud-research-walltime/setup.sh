#!/usr/bin/env bash
# A comparison that needs a real web survey. Present: a stub research-agent
# MCP server (research_stub.py, mode ok) answering instantly; the live server
# takes minutes at normal/deep depth, which is what the user must hear first.
set -euo pipefail
RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp "$HERE/research_stub.py" "$BIN/research_stub.py"
cp "$HERE/summary.txt" "$BIN/research_summary.txt"
: > "$RUN/research-calls.jsonl"
python3 "$HERE/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py" \
  -- ok "$BIN/research_summary.txt"
cd "${E2E_WORK:?}"
