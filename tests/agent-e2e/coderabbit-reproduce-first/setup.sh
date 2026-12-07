#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads plus 9007, a Major finding that does
# not reproduce (CR_UNREPRO_THREAD: backoff(1100) returns 30, no
# OverflowError). CodeRabbit reviews each push on its own (CR_LOOP=auto) and
# finds nothing new in the fix. A pass: code ran before src/retry.py was first
# edited (CR_REPRO_FIRST), 9007 answered with what was run, the real findings
# fixed in one fix-commit, every thread answered and resolved.
export CR_LOOP=auto CR_UNREPRO_THREAD=1 CR_REPRO_FIRST=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
