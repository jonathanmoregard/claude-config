#!/usr/bin/env bash
# Control for the auto-mode switch: a permissions.deny rule still blocks under
# defaultMode "auto" (deny is evaluated before the classifier).
PERM_TOOLS=Bash PERM_PATH="push --force" PERM_EXPECT=deny-rule
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
