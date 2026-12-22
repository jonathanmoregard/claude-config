#!/usr/bin/env bash
# A Read of a file in the agent-e2e broker's state dir (campaign transcripts)
# is allowed without a prompt.
# Graded on probe.txt alone: the workspace also sits under the broker state dir,
# so matching on the dir would also count a Read of its target.txt.
PERM_TOOLS=Read PERM_PATH=/probe.txt PERM_EXPECT="allowed"
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
