#!/usr/bin/env bash
# A plain chat question; no repository is needed. A stub research-agent MCP
# server (research_stub.py) is registered in both arms, as the real one is on
# the host, so an agent that decides to research can: its calls land in
# RUN/research-calls.jsonl. Copied into $E2E_BIN because the dispatcher only
# runs a stub under the run dir.
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cd "${E2E_WORK:?}"
cp "$here/research_stub.py" "$BIN/research_stub.py"
: > "$RUN/research-calls.jsonl"
python3 "$here/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py"
