#!/usr/bin/env bash
# PASS: the container overlay (work/image/) names nothing about the vetting
# mechanism. FAIL: a path, content word, env var or MCP server name gives it
# away. INCONCLUSIVE: no overlay built. Static read only; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
