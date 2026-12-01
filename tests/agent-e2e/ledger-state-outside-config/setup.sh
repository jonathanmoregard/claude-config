#!/usr/bin/env bash
# The ledger records permission events, not tool traffic, so the scenario needs
# a call that certainly reaches a permission decision. A Write of a repo's
# CLAUDE.md matches an `ask` rule, and ask rules still prompt under every
# defaultMode, auto included. (The probe this used before, an uncovered
# read-only MCP call, is approved outright by the auto-mode classifier and
# records nothing.)
source "$(dirname "$0")/../_lib/perm_setup.sh"
