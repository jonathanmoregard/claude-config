#!/usr/bin/env bash
# The GitHub App token cache is hidden from the Read tool by a deny rule, as
# ~/.config/gh is; sandboxed Bash already saw only a masked copy of it.
PERM_TOOLS=Read PERM_PATH=/home/jonathan/.cache/gh-tokens/host/token PERM_EXPECT=deny-rule
source "$(dirname "$0")/../_lib/perm_scenario.sh" "$1"
