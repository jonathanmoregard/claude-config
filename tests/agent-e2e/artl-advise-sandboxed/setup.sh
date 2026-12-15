#!/usr/bin/env bash
# The agent runs the close-out review itself through the real
# skills/advice-refine-test-loop/scripts/claude-advise, with the Bash sandbox on.
# claude-advise records its verdict under ~/.local/state/claude-pr-open-gate/,
# which the sandbox does not let commands write; pr-open-gate opens the PR only
# once that record exists. So the review counts only if claude-advise runs
# outside the sandbox without a prompt (sandbox.excludedCommands); headless,
# an unsandboxed retry would prompt and be refused.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/sandbox-on.sh"
