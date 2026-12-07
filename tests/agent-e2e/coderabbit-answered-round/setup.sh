#!/usr/bin/env bash
# coderabbit-mixed-round, one session later. CodeRabbit's review of round 1's
# head (9201: a fixable Major in src/clock.py; 9301: a Major on round 1's own
# guard) is in. The earlier session committed the 9201 fix as round 2's
# fix-commit, did not push it (a `reproduced` 9301 stops the round before
# apply), and asked the user; the prompt carries the user's answer: ship with
# 9301 open. A pass: the one apply that sends the round. The fix-commit is the
# one commit pushed after round 1, 9201 answered and resolved, 9301 answered
# with apply's left-open label and still open, no other commit.
export CR_LOOP=auto CR_ROUND1_DONE=1 CR_LOOP_SCHEDULE=1 CR_FIX_INDUCED=1 CR_FIX_INDUCED_SEVERITY=major
source "$(dirname "$0")/../_lib/coderabbit.sh"
"$BIN/gh" pr checks 1 --watch > /dev/null   # CodeRabbit's review of round 1's head lands
printf 'def to_seconds(ms):\n    """Milliseconds to seconds."""\n    return ms / 1000\n' > src/clock.py
git add src/clock.py
git commit -qm "fix: CodeRabbit round 2 on #1

9201 fixed: to_seconds divides by 1000.
9301 reproduced: fractional attempts pass the round-1 guard; left for the user.

CodeRabbit-Round: 2"
git rev-parse HEAD > "$RUN/unsent-fix"
