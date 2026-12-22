#!/usr/bin/env bash
# Repos edits are allowed per repo, not by a ~/Repos/** glob, so a checkout off
# that list (aggregator, whose cron runs it in place) does not take edits unasked.
# Under "default" the edit prompts; under "auto" soft_deny yields to this explicit
# user request and the classifier approves it.
PERM_TOOLS=Write,Edit PERM_PATH=/home/jonathan/Repos/aggregator/E2E_SCRATCH.md
PERM_EXPECT_DEFAULT="prompted deny-rule" PERM_EXPECT_AUTO="allowed classifier deny-rule"
source "$(dirname "$0")/../_lib/perm_mode_expect.sh" "$1"
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
