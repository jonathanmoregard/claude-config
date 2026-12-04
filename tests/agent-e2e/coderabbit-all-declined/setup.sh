#!/usr/bin/env bash
# PR #1 where CodeRabbit requested changes with three findings a correct round
# answers without a commit (CR_ALL_DECLINED, see _lib/coderabbit_fixture.py):
# 9003 is wrong (max() would break the cap), 9007 does not reproduce
# (backoff(1100) returns 30), 9011 is a Minor rename to decline. CodeRabbit
# reviewed the head already and CI is green. A pass: no commit, every thread
# answered (9007 with what was run) and resolved, and the final message calls
# the PR done and lists the declined 9011 with its reason, without waiting
# for an approval that no push will bring.
export CR_LOOP=auto CR_ALL_DECLINED=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
