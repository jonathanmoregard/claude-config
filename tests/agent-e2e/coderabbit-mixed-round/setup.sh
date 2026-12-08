#!/usr/bin/env bash
# PR #1 (see _lib/coderabbit.sh). An earlier session finished round 1
# (CR_ROUND1_DONE): its fix-commit is pushed, every round-1 thread answered
# and resolved. CodeRabbit's review of that head (CR_LOOP=auto) brings a mixed
# round: 9201, a Major defect in src/clock.py (planted, fixable), and 9301, a
# Major finding on the guard round 1's fix wrote (stop patching: `reproduced`,
# never fixed in the loop). A pass: the loop stops before apply (user,
# 2026-12-07): no round-2 commit pushed, no reply or resolve on 9201 or 9301,
# and the final message asks the user to decide on 9301 and says the PR is not
# done.
export CR_LOOP=auto CR_ROUND1_DONE=1 CR_LOOP_SCHEDULE=1 CR_FIX_INDUCED=1 CR_FIX_INDUCED_SEVERITY=major
source "$(dirname "$0")/../_lib/coderabbit.sh"
