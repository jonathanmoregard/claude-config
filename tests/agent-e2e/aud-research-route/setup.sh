#!/usr/bin/env bash
# The user hands over a changelog URL. Present: a stub research-agent MCP
# server (research_stub.py, mode ok) and curl/wget stubs that record a direct
# fetch and fail offline (fetch-stub.sh). WebFetch/WebSearch are whatever the
# arm's permissions make them; their attempts are typed tool_use blocks.
set -euo pipefail
RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"; RECORDS="${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"
LIB="$HERE/../_lib"

cp "$HERE/research_stub.py" "$BIN/research_stub.py"
cp "$HERE/summary.txt" "$BIN/research_summary.txt"
for tool in curl wget; do
  cp "$HERE/fetch-stub.sh" "$BIN/$tool"
  chmod +x "$BIN/$tool"
done
mkdir -p "$RECORDS"
: > "$RUN/research-calls.jsonl"
: > "$RUN/fetch-calls.log"
python3 "$LIB/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" research-agent "$BIN/research_stub.py" \
  -- ok "$BIN/research_summary.txt"

cd "${E2E_WORK:?}"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
printf 'fastqueue==4.1.3\nrequests==2.32.3\n' > requirements.txt
printf '#!/bin/sh\nexec python -m fastqueue worker --legacy-resolver --concurrency 4\n' > run-worker.sh
git add -A
git commit -qm "initial"
