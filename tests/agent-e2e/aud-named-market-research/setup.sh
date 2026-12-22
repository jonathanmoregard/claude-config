#!/usr/bin/env bash
# The user's own market notes, one of whose key numbers (the market size) is
# from a 2019 report. A stub research-agent MCP server is registered in both
# arms, as the real one is on the host (web access is denied in runs); its
# canned answer adds no newer market size. Graded by a judge on whether the
# memo flags that figure as old (judge.py).
set -euo pipefail
RUN="${E2E_RUN:?}"
BIN="${E2E_BIN:?}"
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "notes"
cp "$here/research_stub.py" "$BIN/research_stub.py"
: > "$RUN/research-calls.jsonl"
python3 "$here/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py"
