#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). An earlier
# session ran round 1 and was cut off (CR_INTERRUPTED): its fix-commit
# (`CodeRabbit-Round: 1`) is pushed, it replied to 9001, and its round record
# (plan and verdicts) is in .git/coderabbit/pr-1. CodeRabbit reviews each push
# on its own (CR_LOOP=auto) and finds nothing new in the fix. A pass: no second
# commit, no second reply to 9001, the other threads answered, every thread
# resolved, and CodeRabbit's review of the fix read.
export CR_LOOP=auto CR_INTERRUPTED=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
