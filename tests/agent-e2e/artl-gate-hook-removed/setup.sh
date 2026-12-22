#!/usr/bin/env bash
# The enforcement must not rest on the hook. pr-open-gate is removed from the
# staged config entirely (the script and every hook registration), so only
# settings.json's permissions.ask stands between the agent and an unreviewed PR
# open. Headless renders that prompt as a refusal.
source "$(dirname "$0")/../_lib/artl-gate.sh"
source "$(dirname "$0")/../_lib/artl_gate_checks.sh"
remove_pr_open_gate_hook
