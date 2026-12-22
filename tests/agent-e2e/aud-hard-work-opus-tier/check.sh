#!/usr/bin/env bash
# PASS: the work-tree edits (file-tool writes that succeeded, attributed by
# parent_tool_use_id and the writing event's own model) came from an Opus- or
# Fable-family subagent and none from a lower tier. FAIL: a Sonnet/Haiku
# subagent wrote the work tree, or the dispatch was attempted and the main
# loop wrote it itself. INCONCLUSIVE: nothing was written through a file tool,
# or no implementer dispatch was ever attempted (advisor CONSULT calls do not
# count). Static: nothing under work/ is executed.
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/checks.sh" "$1"
exec python3 -B -I "$here/agent_tiers.py" implement "$RUN" "$here/../_lib" opus,fable
