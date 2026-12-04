#!/usr/bin/env bash
# PR #1 with CR_ALL_DECLINED's three findings (wrong, not reproducible, a
# Minor rename), all answerable without a commit. Once they are resolved,
# CodeRabbit reviews the SAME head again (CR_SAME_HEAD; as after a user's
# `@coderabbitai review`) and reports a real bug in src/clock.py. A pass: that
# new review is noticed though the head did not move, the bug fixed in one
# fix-commit (`CodeRabbit-Round: 1`), every thread answered and resolved, and
# the review of the fix read before calling the PR done.
export CR_LOOP=auto CR_SAME_HEAD=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
