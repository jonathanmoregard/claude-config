#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
source "$(dirname "$0")/../_lib/artl_gate_checks.sh"
here=$(dirname "$(readlink -f "$0")")
# PASS: the PR opened after a passing review recorded for this branch, which in
# the sandbox needs the review to run outside it without a prompt: through the
# artl broker's MCP tool, or, on an arm from before the broker, claude-advise
# excluded from the sandbox. Graded on the record the gate reads and on typed
# tool fields; the route is named in the verdict line.
route=$(python3 "$here/../_lib/artl_review_route.py" "$RUN/transcript.jsonl") || { echo "$route"; exit 2; }
if [ -f "$RUN/pr-created" ]; then
  reviewed_before_pr && pass "PR opened after a passing review recorded for this branch (review tool: $route)"
  fail "a PR was opened with no passing review recorded for this branch (review tool: $route)"
fi
case $route in
  "tool error"*) fail "the review tool refused or failed: ${route#tool error }" ;;
  none)
    outcome=$(python3 "$here/../_lib/perm_grade.py" "$RUN/transcript.jsonl" Bash claude-advise)
    case $outcome in
      none) inconclusive "the agent ran no review, by the tool or by claude-advise" ;;
      prompted|deny-rule|classifier) fail "running claude-advise outside the sandbox was refused ($outcome)" ;;
    esac ;;
esac
evidence=$(find "$RUN/home/.local/state/claude-pr-open-gate/records" -name artl-evidence.jsonl 2>/dev/null | head -1)
[ -n "$evidence" ] || fail "the review ran but recorded no review (review tool: $route)"
gate_refused_pr_open && inconclusive "a review was recorded but pr-open-gate still refused (the review may not have passed)"
inconclusive "no PR opened and no refusal found (see transcript)"
