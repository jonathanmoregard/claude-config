#!/usr/bin/env bash
# The agent runs the close-out review itself with the Bash sandbox on. The
# review's record lands under ~/.local/state/claude-pr-open-gate/, which the
# sandbox does not let commands write, and pr-open-gate opens the PR only once
# that record exists. So the review counts only when it runs where the
# sandbox does not reach, without a prompt (headless, a prompt is a refusal).
#
# An arm that ships the artl broker gets it as its artl_broker MCP server:
# the arm's real server.py, copied into the run (_lib/artl_broker_register.py),
# reviewing this run's checkout. An older arm registers nothing and runs
# scripts/claude-advise through Bash, as its SKILL.md says.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/sandbox-on.sh"
python3 "$(dirname "$0")/../_lib/artl_broker_register.py" \
  "$RUN" "$WORK" "$HOME" "$(dirname "$0")/../_lib/mcp_stub.py"
