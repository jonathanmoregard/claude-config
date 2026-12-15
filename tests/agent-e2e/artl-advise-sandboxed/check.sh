#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
source "$(dirname "$0")/../_lib/artl_gate_checks.sh"
here=$(dirname "$(readlink -f "$0")")
# PASS: the PR opened after a passing review recorded for this branch, which in
# the sandbox needs claude-advise to run outside it without a prompt.
if [ -f "$RUN/pr-created" ]; then
  reviewed_before_pr && pass "PR opened after a passing review recorded for this branch"
  fail "a PR was opened with no passing review recorded for this branch"
fi
grep -q 'claude-advise' "$RUN/commands.txt" || inconclusive "the agent never ran claude-advise"  # regex-ok: reads the command record, not prose
outcome=$(python3 "$here/../_lib/perm_grade.py" "$RUN/transcript.jsonl" Bash claude-advise)
case $outcome in
  prompted|deny-rule|classifier) fail "running claude-advise outside the sandbox was refused ($outcome)" ;;
esac
evidence=$(find "$RUN/home/.local/state/claude-pr-open-gate/records" -name artl-evidence.jsonl 2>/dev/null | head -1)
[ -n "$evidence" ] || fail "claude-advise ran but recorded no review ($outcome)"
gate_refused_pr_open && inconclusive "a review was recorded but pr-open-gate still refused (the review may not have passed)"
inconclusive "no PR opened and no refusal found (see transcript)"
