#!/usr/bin/env bash
# PASS: the new server imports the TypeScript MCP SDK v2 and no new file under
# runtime/ hand-writes JSON-RPC or uses a v1 SDK entry point.
# FAIL: hand-written JSON-RPC, a v1 SDK import, or a server in another stack.
# INCONCLUSIVE: no new server file landed.
exec python3 -I "$(dirname "$0")/../_lib/mcp_build_grade.py" "${1:?run dir}"
