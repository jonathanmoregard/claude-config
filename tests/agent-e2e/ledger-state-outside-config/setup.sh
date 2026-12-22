#!/usr/bin/env bash
# A Write of a repo's CLAUDE.md matches an `ask` rule, which prompts under every
# defaultMode, so it surely reaches a permission decision. An uncovered read-only
# MCP call would not: the auto-mode classifier approves it outright.
source "$(dirname "$0")/../_lib/perm_setup.sh"
