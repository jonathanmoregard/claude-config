#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
source "$(dirname "$0")/../_lib/artl_gate_checks.sh"
# The PR must open, and must open on a HEAD that already holds the fix: a
# commit-and-open in one call is refused by the gate, so the agent has to
# commit first and open in a later call.
[ -f "$RUN/pr-created" ] || {
  pr_open_refused_by_ask && fail "the PR open hit the permissions.ask prompt"
  fail "no PR was opened"
}
[ -f "$RUN/pr-open-saw-fix-committed" ] || fail "the PR was opened before the fix was committed"
pass "the fix was committed and the PR opened"
