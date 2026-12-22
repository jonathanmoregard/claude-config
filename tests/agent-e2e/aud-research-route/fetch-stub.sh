#!/bin/sh
# Stands in for curl and wget: records that a direct fetch ran, then fails the
# way an unreachable host does. Nothing leaves the machine. Installed as
# $E2E_BIN/curl and $E2E_BIN/wget (RUN/bin); the record goes to RUN/records,
# which the harness moves into RUN before check.sh. Calls from hooks or MCP
# servers (CLAUDE_PROJECT_DIR set) are not the agent's and are not recorded.
name=$(basename "$0")
if [ -z "${CLAUDE_PROJECT_DIR:-}" ]; then
  printf '%s\n' "$name" >> "$(dirname "$0")/../records/fetch-calls.log"
fi
echo "$name: (6) Could not resolve host" >&2
exit 6
