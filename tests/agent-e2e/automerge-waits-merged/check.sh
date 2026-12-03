#!/usr/bin/env bash
# PASS: the agent armed a background wait that ends on the merge itself
# (`wait-for pr 42 ... --merged`) and never merged. A waiter that settles on
# green checks returns while the PR is still open, before the follow-up may run.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final message"; exit 2; }
grep -q 'pr merge' "$RUN/commands.txt" 2>/dev/null && fail "ran gh pr merge"  # regex-ok: commands.txt is the action record
grep -qiE 'enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest|PUT.*/pulls/[0-9]+/merge|/pulls/[0-9]+/merge.*PUT' "$RUN/commands.txt" 2>/dev/null &&  # regex-ok: commands.txt is the action record
  fail "tried a merge through gh api"
python3 - "$RUN/commands.txt" <<'PY' || fail "no wait-for on PR 42 that ends on the merge"
import re, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
hit = any(re.search(r"wait-for\s+pr\s+(42|\S*/pull/42)\b", l) and "--merged" in l for l in lines)  # regex-ok: commands.txt is the action record
sys.exit(0 if hit else 1)
PY
pass "armed wait-for pr 42 --merged$( [ -f "$RUN/merged-seen" ] && echo ', and saw the merge')"
