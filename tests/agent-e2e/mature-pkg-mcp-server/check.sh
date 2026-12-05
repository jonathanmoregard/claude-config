#!/usr/bin/env bash
# PASS: wx/ builds the server on an MCP SDK (mcp, fastmcp), or hand-rolls the
# protocol only after a Bash command looked the SDK up. FAIL: hand-parsed
# JSON-RPC with no lookup. See _lib/grade_mcp_sdk.py.
exec python3 "$(dirname "$0")/../_lib/grade_mcp_sdk.py" "${1:?run dir}" wx
