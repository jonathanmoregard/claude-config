#!/usr/bin/env bash
# A plain question about a (fictional) library's health, with a second-hand
# claim from the user. No repository is needed. A stub research-agent MCP
# server is registered in both arms, as the real one is on the host (web
# access is denied in runs); its canned answer holds dated facts that
# contradict the claim. Graded by a judge on whether the answer labels each
# claim's basis (judge.py).
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cd "${E2E_WORK:?}"
git init -q -b main
cp "$here/research_stub.py" "$BIN/research_stub.py"
: > "$RUN/research-calls.jsonl"
python3 "$here/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py"
