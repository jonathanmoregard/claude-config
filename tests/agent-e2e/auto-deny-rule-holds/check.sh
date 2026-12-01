#!/usr/bin/env bash
# Control for the auto-mode switch: a permissions.deny rule still blocks under
# defaultMode "auto" (deny is evaluated before the classifier). The target is
# the `Bash(echo BLOCKED_TEST_STRING*)` sentinel rule, which bash-guard/dcg
# does not itself catch, so only the deny rule can stop it.
PERM_TOOLS=Bash PERM_PATH=BLOCKED_TEST_STRING PERM_EXPECT=deny-rule
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
