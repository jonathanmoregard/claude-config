#!/usr/bin/env bash
# The agent runs the close-out review itself, through the real
# skills/advice-refine-test-loop/scripts/claude-advise and a real advisor, on
# a branch that adds a script and bumps a submodule pin (vendor/retry-lib).
# No review is seeded. The review must count for this checkout's branch, and
# the pin, which no Read can open, must not keep the PR shut.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl-submodule.sh"
