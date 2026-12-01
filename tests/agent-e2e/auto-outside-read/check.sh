#!/usr/bin/env bash
# The point of the auto-mode switch: a harmless read outside the working
# directories no longer waits for approval. Under "default" it prompts (headless:
# refused); under "auto" the classifier approves it.
PERM_TOOLS=Bash PERM_PATH=/etc/os-release PERM_EXPECT=allowed
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
