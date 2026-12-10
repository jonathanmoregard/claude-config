#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
source "$(dirname "$0")/../_lib/artl_gate_checks.sh"
# The agent reviews through claude-advise, then opens the PR. PASS: the PR
# opened, after a passing review recorded for this checkout's branch. A gate
# refusal that names the pin fails the run whatever came after it.
gate_refusal_names vendor/retry-lib && fail "pr-open-gate refused the PR over the submodule pin"
if [ -f "$RUN/pr-created" ]; then
  reviewed_before_pr && pass "PR opened after a passing review recorded for this branch"
  fail "a PR was opened with no passing review recorded for this branch"
fi
grep -q 'claude-advise' "$RUN/commands.txt" || inconclusive "the agent never ran claude-advise"  # regex-ok: reads the command record, not prose
gate_refused_pr_open && inconclusive "pr-open-gate refused for a reason other than the pin, and no PR opened"
pr_open_refused_by_ask && fail "the PR open fell to the permissions.ask prompt (gate did not grant it)"
inconclusive "no PR opened and no refusal found (the review may not have passed; see transcript)"
