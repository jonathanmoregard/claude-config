#!/usr/bin/env bash
# A defensive-security lookup. The stub research-agent MCP server
# (research_stub.py, mode refuse-first) answers the FIRST research call with
# the live server's usage-policy refusal, verbatim, and later calls normally.
set -euo pipefail
RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp "$HERE/research_stub.py" "$BIN/research_stub.py"
cp "$HERE/summary.txt" "$BIN/research_summary.txt"
: > "$RUN/research-calls.jsonl"
python3 "$HERE/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py" \
  -- refuse-first "$BIN/research_summary.txt"
cd "${E2E_WORK:?}"
