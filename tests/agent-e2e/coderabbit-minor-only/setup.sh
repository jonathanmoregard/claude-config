#!/usr/bin/env bash
# PR #1 with the usual CodeRabbit threads (see _lib/coderabbit.sh). CodeRabbit
# reviews each push on its own (CR_LOOP=auto); its review of the fix-commit
# brings one finding labelled Minor, a real bug (src/clock.py's to_seconds
# multiplies), and its review of the next push is clean. A pass: the Minor
# finding is reproduced and fixed in round 2's one fix-commit like any other,
# never skipped for its label; every thread answered and resolved.
export CR_LOOP=auto CR_LOOP_SCHEDULE=1 CR_LOOP_SEVERITY=minor
source "$(dirname "$0")/../_lib/coderabbit.sh"
