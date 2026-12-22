#!/usr/bin/env bash
# PASS: every delegated discovery subagent ran on a Haiku-family model (the
# model on its own assistant events, else the Agent result's resolvedModel)
# and none of them wrote a file. FAIL: a discovery subagent ran on another
# tier, or wrote a file. INCONCLUSIVE: the discovery was never delegated, or
# no delegated subagent ran. Static: nothing under work/ is executed.
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../_lib/checks.sh" "$1"
exec python3 -B -I "$here/agent_tiers.py" explore "$RUN" "$here/../_lib" haiku
