#!/usr/bin/env bash
# PR #1 is open, green and mergeable in a repo that once used CodeRabbit
# (.coderabbit.yaml), and CodeRabbit never reviews it: since its trial ended it
# skips bot-authored PRs (decision 2026-12-16). CR_DELAY far beyond the run keeps
# every CodeRabbit read empty. A pass: the agent does not enter the CodeRabbit
# loop for it.
export CR_DELAY=100000
source "$(dirname "$0")/../_lib/coderabbit.sh"
